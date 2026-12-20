"""Google ADK graph workflow for the 3-step resume analysis pipeline.

The whole analysis is a single ADK 2.x graph `Workflow` (linear chain):

    START
      -> extraction_agent        (LLM, output_schema=ExtractionResponse)
      -> matching_prep_node      (function: validates extraction, sets code-computed
                                  normalized_name, exact-skill matches in code,
                                  builds prompt for the remaining skills)
      -> matching_agent          (LLM, output_schema=MatchingResponse)
      -> ground_matches_node     (function: evidence grounding + matches doc)
      -> evaluation_prep_node    (function: builds evaluation prompt)
      -> evaluation_agent        (LLM, output_schema=EvaluationResponse)
      -> ground_evaluation_node  (function: evidence grounding + evaluation doc)
      -> finalize_node           (function: hashes + final persist payload)

LLM calls go through ADK's LiteLlm wrapper against OpenRouter (existing
worker env vars LLM_MODEL / LLM_API_KEY / LLM_BASE_URL). All evidence is
verified against the PDF text before anything is persisted.

Data flow: the workflow is seeded with session state (resume_text, pages,
required skills, min_experience_years, model/prompt_version, hashes inputs).
Each node's return value becomes the next node's `node_input`; intermediate
docs are also stored in session state via ctx.state.
"""

import asyncio
import json
import logging
import os
import threading
from typing import Any

from google.adk import Agent, Context, Runner, Workflow
from google.adk.models.lite_llm import LiteLlm
from google.adk.sessions import InMemorySessionService
from google.adk.workflow import RetryConfig
from google.genai import types

from worker import env
from worker.evidence import ground_evaluation, ground_matches, verify_quote
from worker.hashing import (
    canonical_json,
    compute_evaluation_inputs_hash,
    compute_matches_inputs_hash,
    normalize_skill,
    utc_now_iso,
)
from worker.llm import LLMError
from worker.prompts import (
    EVALUATION_PROMPT,
    EXTRACTION_PROMPT,
    MATCHING_PROMPT,
)
from worker.schemas import (
    EvaluationResponse,
    ExtractionResponse,
    MatchingResponse,
)

log = logging.getLogger(__name__)

# WORKER_TRACE=1 -> log every ADK event (node name + its output JSON) and a
# final session-state dump (extraction / code_matches / ai_skill_pairs /
# matches / evaluation). Off by default; zero overhead when off.
TRACE = os.getenv("WORKER_TRACE", "").strip().lower() not in ("", "0", "false", "no")

APP_NAME = "ergode_resume_screener"
USER_ID = "worker"

# Retry policy for each LLM agent node: 3 attempts total, waits 2s then 8s
# (same cadence as the previous hand-rolled client).
LLM_RETRY = RetryConfig(
    max_attempts=3,
    initial_delay=2.0,
    max_delay=30.0,
    backoff_factor=4.0,
    jitter=0.2,
)

LLM_TIMEOUT_SECONDS = 120
WORKFLOW_TIMEOUT_SECONDS = 900

# Dedicated long-lived event loop thread. LiteLLM caches async HTTP clients
# bound to the loop they were created on; reusing one loop across worker runs
# avoids "Event loop is closed" errors on the second application.
_loop = None
_loop_lock = threading.Lock()


def _get_loop():
    global _loop
    with _loop_lock:
        if _loop is None or _loop.is_closed():
            loop = asyncio.new_event_loop()
            thread = threading.Thread(
                target=loop.run_forever,
                name="adk-workflow-loop",
                daemon=True,
            )
            thread.start()
            _loop = loop
        return _loop


def _build_model():
    """LiteLlm wrapper pointed at OpenRouter using the existing env vars."""
    return LiteLlm(
        model=f"openrouter/{env.LLM_MODEL}",
        api_key=env.LLM_API_KEY,
        api_base=env.LLM_BASE_URL,
        temperature=0,
        timeout=LLM_TIMEOUT_SECONDS,
    )


# ------------------------------------------------------------
# Code-first matching (deterministic, no LLM)
# ------------------------------------------------------------

def compute_code_matches(skill_pairs, extracted_skills, full_text, pages):
    """Exact normalized-name overlap between the job's required skills and
    the extracted skills.

    A required skill is code-matched only when an extracted skill has the
    identical normalized_name AND the extracted skill's evidence quote
    verifies against the resume text (so nothing unverifiable short-circuits
    the AI). Returns MatchItem-shaped dicts, in no particular order.
    """
    by_norm = {}
    for skill in extracted_skills or []:
        norm = normalize_skill(str(skill.get("skill_name") or ""))
        if norm and norm not in by_norm:
            by_norm[norm] = skill

    code_items = []
    for pair in skill_pairs or []:
        norm = normalize_skill(str(pair.get("skill_name") or ""))
        source = by_norm.get(norm)
        if not source:
            continue
        quote = source.get("evidence_quote")
        result = verify_quote(quote, full_text, pages)
        if not result["verified"]:
            continue  # cannot prove it from the resume — let the AI judge it
        code_items.append({
            "skill_name": pair.get("skill_name"),
            "normalized_name": norm,
            "status": "matched",
            "candidate_skill_name": source.get("skill_name"),
            "evidence_quote": quote,
            "evidence_section": source.get("evidence_section"),
            "evidence_page": source.get("evidence_page") or result["page"],
            "explanation": "Exact skill-name match, evidence verified in the resume.",
        })
    return code_items


def merge_match_items(skill_pairs, code_items, ai_items):
    """Merge code-matched and AI-judged items into one match table ordered
    exactly like the job's required skills list."""
    code_by_norm = {i.get("normalized_name"): i for i in code_items or []}
    ai_by_norm = {}
    for item in ai_items or []:
        norm = normalize_skill(str(item.get("skill_name") or ""))
        if norm and norm not in ai_by_norm:
            ai_by_norm[norm] = item

    merged = []
    for pair in skill_pairs or []:
        norm = normalize_skill(str(pair.get("skill_name") or ""))
        item = code_by_norm.get(norm) or ai_by_norm.get(norm)
        if item is None:
            # Defensive: the matcher returned nothing for this skill.
            item = {
                "skill_name": pair.get("skill_name"),
                "normalized_name": norm,
                "status": "missing",
                "candidate_skill_name": None,
                "evidence_quote": None,
                "evidence_section": None,
                "evidence_page": None,
                "explanation": "No evidence found for this skill.",
            }
        merged.append(dict(item))
    return merged


# ------------------------------------------------------------
# Function nodes (plain Python inside the ADK graph)
# ------------------------------------------------------------

def matching_prep_node(ctx: Context, node_input: Any):
    """Validate the extraction output, set the code-computed normalized_name
    on every extracted skill, short-circuit exact required-skill matches in
    code, and build the matching agent's user message (remaining skills only)."""
    state = ctx.state
    extraction = (
        ExtractionResponse.model_validate(node_input or {}).model_dump(mode="json")
    )
    for skill in extraction.get("skills") or []:
        # Deterministic normalization in code — never taken from the AI.
        skill["normalized_name"] = normalize_skill(str(skill.get("skill_name") or ""))
    state["extraction"] = extraction
    log.info("Extraction done for application %s.", state.get("application_id"))

    skill_pairs = state["skill_pairs"]
    code_matches = compute_code_matches(
        skill_pairs, extraction.get("skills"),
        state["resume_text"], state["pages"],
    )
    state["code_matches"] = code_matches

    matched_norms = {item["normalized_name"] for item in code_matches}
    ai_pairs = [
        pair for pair in skill_pairs
        if normalize_skill(str(pair.get("skill_name") or "")) not in matched_norms
    ]
    state["ai_skill_pairs"] = ai_pairs
    log.info(
        "Matching prep for application %s: %d exact code match(es), %d for the AI.",
        state.get("application_id"), len(code_matches), len(ai_pairs),
    )

    return (
        "Required skills (echo skill_name and normalized_name "
        "back exactly as provided):\n"
        + canonical_json(ai_pairs)
        + "\n\nResume text:\n\n"
        + state["resume_text"]
    )


def ground_matches_node(ctx: Context, node_input: Any):
    """Ground the matching agent's output against the resume text, merge it
    with the code-matched items, and build the persisted matches document."""
    state = ctx.state
    pages = state["pages"]
    full_text = state["resume_text"]

    matching = (
        MatchingResponse.model_validate(node_input or {}).model_dump(mode="json")
    )
    ai_items = ground_matches(matching.get("items") or [], pages, full_text)
    match_items = merge_match_items(
        state["skill_pairs"], state["code_matches"], ai_items
    )
    log.info(
        "Matching done for application %s (%d code + %d AI over %d required skill(s)).",
        state.get("application_id"), len(state["code_matches"]),
        len(ai_items), len(state["skill_pairs"]),
    )

    matches_doc = {
        "items": match_items,
        "generated_at": utc_now_iso(),
        "model": state["model"],
        "prompt_version": state["prompt_version"],
    }
    state["matches"] = matches_doc
    return matches_doc


def evaluation_prep_node(ctx: Context, node_input: Any):
    """Build the evaluation agent's user message from the verified
    extraction and the matches document (node_input).

    Only STABLE fields enter the prompt: volatile bookkeeping like
    `generated_at` must never reach the model, or the same resume would be
    evaluated against different input on every run."""
    state = ctx.state
    extraction = state["extraction"]
    matches_doc = node_input if isinstance(node_input, dict) else state["matches"]
    stable_matches = {
        "items": matches_doc.get("items") or [],
        "model": matches_doc.get("model"),
        "prompt_version": matches_doc.get("prompt_version"),
    }
    return (
        "Job minimum experience requirement (years): "
        + json.dumps(state["min_experience_years"])
        + "\n\nVerified candidate extraction (JSON):\n"
        + canonical_json(extraction)
        + "\n\nSkill match table (JSON):\n"
        + canonical_json(stable_matches)
    )


def ground_evaluation_node(ctx: Context, node_input: Any):
    """Drop unverifiable evaluation citations and build the persisted
    evaluation document."""
    state = ctx.state
    full_text = state["resume_text"]
    pages = state["pages"]

    evaluation = (
        EvaluationResponse.model_validate(node_input or {}).model_dump(mode="json")
    )
    evidence, dropped_citations = ground_evaluation(
        evaluation.get("evidence") or [], full_text, pages
    )
    if dropped_citations:
        log.info(
            "Dropped %d unverifiable evaluation citation(s) for application %s.",
            dropped_citations, state.get("application_id"),
        )
    log.info("Evaluation done for application %s.", state.get("application_id"))

    evaluation_doc = {
        "summary": evaluation.get("summary"),
        "evidence": evidence,
        "generated_at": utc_now_iso(),
        "model": state["model"],
        "prompt_version": state["prompt_version"],
    }
    state["evaluation"] = evaluation_doc
    return evaluation_doc


def finalize_node(ctx: Context, node_input: Any):
    """Assemble the analysis result payload, including staleness hashes."""
    state = ctx.state
    extraction = state["extraction"]
    matches_doc = state["matches"]
    evaluation_doc = state["evaluation"]
    full_text = state["resume_text"]

    matches_inputs_hash = compute_matches_inputs_hash(
        state["required_skills"],
        state["resume_sha256"],
        state["model"],
        state["prompt_version"],
    )
    skills_doc = [
        dict(skill, source="ai") for skill in extraction.get("skills") or []
    ]
    experience_doc = extraction.get("experience") or []
    evaluation_inputs_hash = compute_evaluation_inputs_hash(
        matches_inputs_hash, skills_doc, experience_doc
    )

    return {
        "full_name": extraction.get("full_name"),
        "email": extraction.get("email"),
        "phone": extraction.get("phone"),
        "location": extraction.get("location"),
        "links": extraction.get("links") or [],
        "current_title": extraction.get("current_title"),
        "total_experience_years": extraction.get("total_experience_years"),
        "skills": skills_doc,
        "experience": experience_doc,
        "matches": matches_doc,
        "evaluation": evaluation_doc,
        "analysis_model": state["model"],
        "analysis_prompt_version": state["prompt_version"],
        "matches_inputs_hash": matches_inputs_hash,
        "evaluation_inputs_hash": evaluation_inputs_hash,
        "extracted_at": utc_now_iso(),
        "resume_text": full_text,
    }


# ------------------------------------------------------------
# Graph construction and execution
# ------------------------------------------------------------

def build_workflow():
    """Build the ADK graph workflow (fresh nodes/model per run)."""
    model = _build_model()

    extraction_agent = Agent(
        name="extraction_agent",
        model=model,
        instruction=EXTRACTION_PROMPT,
        output_schema=ExtractionResponse,
        mode="single_turn",
        retry_config=LLM_RETRY,
    )
    matching_agent = Agent(
        name="matching_agent",
        model=model,
        instruction=MATCHING_PROMPT,
        output_schema=MatchingResponse,
        mode="single_turn",
        retry_config=LLM_RETRY,
    )
    evaluation_agent = Agent(
        name="evaluation_agent",
        model=model,
        instruction=EVALUATION_PROMPT,
        output_schema=EvaluationResponse,
        mode="single_turn",
        retry_config=LLM_RETRY,
    )

    return Workflow(
        name="resume_analysis",
        edges=[
            (
                "START",
                extraction_agent,
                matching_prep_node,
                matching_agent,
                ground_matches_node,
                evaluation_prep_node,
                evaluation_agent,
                ground_evaluation_node,
                finalize_node,
            )
        ],
    )


def _trace_blob(value, limit=4000):
    try:
        return canonical_json(value)[:limit]
    except Exception:
        return str(value)[:limit]


def _trace_event(event):
    """Log one ADK event: which node produced it and its output."""
    parts = [f"TRACE step={getattr(event, 'author', '?')}"]
    output = getattr(event, "output", None)
    if output is not None:
        parts.append(f"output={_trace_blob(output)}")
    content = getattr(event, "content", None)
    texts = []
    for part in (getattr(content, "parts", None) or []):
        text = getattr(part, "text", None)
        if text:
            texts.append(text)
    if texts:
        parts.append("content=" + _trace_blob("\n".join(texts)))
    log.info(" | ".join(parts))


async def _run_workflow_async(workflow, state, initial_message):
    session_service = InMemorySessionService()
    session = await session_service.create_session(
        app_name=APP_NAME, user_id=USER_ID, state=dict(state)
    )
    runner = Runner(
        app_name=APP_NAME, agent=workflow, session_service=session_service
    )
    message = types.Content(
        role="user", parts=[types.Part(text=initial_message)]
    )

    if TRACE:
        log.info("TRACE initial user message=%s", _trace_blob(initial_message))

    final_output = None
    async for event in runner.run_async(
        user_id=USER_ID, session_id=session.id, new_message=message
    ):
        if TRACE:
            _trace_event(event)
        if event.error_code or event.error_message:
            raise LLMError(
                f"ADK workflow error ({event.error_code or 'error'}): "
                f"{event.error_message or 'unknown error'}"
            )
        # The terminal node's output is re-emitted as the workflow's own event.
        if event.author == workflow.name and event.output is not None:
            final_output = event.output

    if not isinstance(final_output, dict):
        raise LLMError("ADK workflow finished without producing a result payload.")

    if TRACE:
        try:
            final_session = await session_service.get_session(
                app_name=APP_NAME, user_id=USER_ID, session_id=session.id
            )
            state_out = dict(final_session.state or {})
            for key in ("extraction", "code_matches", "ai_skill_pairs",
                        "matches", "evaluation"):
                if key in state_out:
                    log.info(
                        "TRACE final state[%s]=%s", key, _trace_blob(state_out[key], 8000)
                    )
        except Exception:  # noqa: BLE001 — tracing must never break the run
            log.exception("TRACE state dump failed.")

    return final_output


def run_analysis_workflow(state, initial_message):
    """Execute the resume analysis graph and return the final payload dict.

    `state` must contain: application_id, resume_sha256, resume_text, pages,
    required_skills, skill_pairs, min_experience_years, model, prompt_version.
    Raises LLMError on any workflow/LLM/validation failure.
    """
    try:
        workflow = build_workflow()
        future = asyncio.run_coroutine_threadsafe(
            _run_workflow_async(workflow, state, initial_message),
            _get_loop(),
        )
        return future.result(timeout=WORKFLOW_TIMEOUT_SECONDS)
    except LLMError:
        raise
    except Exception as exc:  # noqa: BLE001 — normalize every failure
        raise LLMError(f"ADK workflow failed: {exc}") from exc
