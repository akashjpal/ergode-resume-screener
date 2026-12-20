"""Three-call analysis pipeline for one resume.

Calls: (1) extraction, (2) skill matching against the job's required skills,
(3) grounded evaluation summary. All evidence is verified against the PDF
text before anything is persisted.

----------------------------------------------------------------------------
HASH CONTRACT (must stay byte-identical to backend/api/src/staleness.ts,
written independently on the Node side — the spec below is authoritative):

- normalizeSkillSet: for each required skill string s, compute
      re.sub(r'\\s+', ' ', s.strip()).lower()
  (strip -> collapse whitespace runs to one space -> lowercase), keep unique
  values only, then sort with default lexicographic ordering. Note: Python
  sorts by Unicode code point and JS Array.prototype.sort() by UTF-16 code
  unit; these agree for all BMP characters, which is what skill strings use.

- matches_inputs_hash = sha256( utf8( json_dumps(
      {'skills': normalized_set,
       'resume_sha256': application.resume_sha256,
       'prompt_version': PROMPT_VERSION,
       'model': LLM_MODEL} ) ) )
  where json_dumps uses separators=(',', ':') and ensure_ascii=False —
  exactly the bytes Node's JSON.stringify emits for the same object
  (compact, raw UTF-8, insertion key order, both sides building the object
  literal in the key order shown above).

- evaluation_inputs_hash = sha256( utf8( json_dumps(
      {'matches_inputs_hash': matches_inputs_hash,
       'skills': skills_doc,          # persisted applications.skills JSONB
       'experience': experience_doc}  # persisted applications.experience JSONB
   ) ) )
  with the same separators/ensure_ascii flags; null docs become None.
----------------------------------------------------------------------------
"""

import hashlib
import json
import logging
import re
from datetime import datetime, timezone

from worker import env
from worker.evidence import ground_evaluation, ground_matches
from worker.extraction import extract_per_page, total_text
from worker.llm import (
    EvaluationResponse,
    ExtractionResponse,
    MatchingResponse,
    call_llm,
)
from worker.prompts import (
    EVALUATION_PROMPT,
    EVALUATION_SCHEMA,
    EXTRACTION_PROMPT,
    EXTRACTION_SCHEMA,
    MATCHING_PROMPT,
    MATCHING_SCHEMA,
    PROMPT_VERSION,
)

log = logging.getLogger(__name__)


def normalize_skill(skill):
    """Canonical skill form — MUST stay byte-identical to normalizeSkillSet
    in backend/api/src/staleness.ts (strip -> collapse whitespace -> lower)."""
    return re.sub(r"\s+", " ", skill.strip()).lower()


def _utc_now_iso():
    """UTC timestamp in the same style as JS new Date().toISOString()."""
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _canonical_json(obj):
    """Node JSON.stringify counterpart: compact separators, raw UTF-8,
    insertion key order."""
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def compute_matches_inputs_hash(required_skills, resume_sha256, model, prompt_version):
    """Normalized required-skill set + inputs -> sha256 hex digest.

    See the HASH CONTRACT in this module's docstring.
    """
    normalized = sorted({normalize_skill(s) for s in required_skills})
    payload = {
        "skills": normalized,
        "resume_sha256": resume_sha256,
        "prompt_version": prompt_version,
        "model": model,
    }
    return hashlib.sha256(_canonical_json(payload).encode("utf-8")).hexdigest()


def compute_evaluation_inputs_hash(matches_inputs_hash, skills_doc, experience_doc):
    """Persisted docs + matches hash -> sha256 hex digest.

    skills_doc/experience_doc are the persisted JSONB documents (or None
    when absent). See the HASH CONTRACT in this module's docstring.
    """
    payload = {
        "matches_inputs_hash": matches_inputs_hash,
        "skills": skills_doc,
        "experience": experience_doc,
    }
    return hashlib.sha256(_canonical_json(payload).encode("utf-8")).hexdigest()


def analyze_resume(application, job, pdf_bytes):
    """Run the full 3-call analysis for one application.

    application: the claimed applications row (dict).
    job: the jobs row (dict, needs 'skills' and 'min_experience_years').
    pdf_bytes: raw resume PDF bytes.

    Returns the payload dict for persist_results().
    """
    pages = extract_per_page(pdf_bytes)
    full_text = total_text(pages)

    # ---- Call 1: extraction ------------------------------------------------
    extraction = call_llm(
        [
            {"role": "system", "content": EXTRACTION_PROMPT},
            {"role": "user", "content": "Resume text:\n\n" + full_text},
        ],
        EXTRACTION_SCHEMA,
        ExtractionResponse,
    )
    log.info("Extraction done for application %s.", application.get("id"))

    # ---- Call 2: matching --------------------------------------------------
    required_skills = list(job.get("skills") or [])
    skill_pairs = [
        {"skill_name": s, "normalized_name": normalize_skill(s)}
        for s in required_skills
    ]
    matching = call_llm(
        [
            {"role": "system", "content": MATCHING_PROMPT},
            {
                "role": "user",
                "content": (
                    "Required skills (echo skill_name and normalized_name "
                    "back exactly as provided):\n"
                    + _canonical_json(skill_pairs)
                    + "\n\nResume text:\n\n"
                    + full_text
                ),
            },
        ],
        MATCHING_SCHEMA,
        MatchingResponse,
    )
    match_items = ground_matches(matching.get("items") or [], pages, full_text)
    log.info(
        "Matching done for application %s (%d required skill(s)).",
        application.get("id"), len(match_items),
    )

    matches_doc = {
        "items": match_items,
        "generated_at": _utc_now_iso(),
        "model": env.LLM_MODEL,
        "prompt_version": PROMPT_VERSION,
    }

    # ---- Call 3: evaluation -------------------------------------------------
    evaluation = call_llm(
        [
            {"role": "system", "content": EVALUATION_PROMPT},
            {
                "role": "user",
                "content": (
                    "Job minimum experience requirement (years): "
                    + json.dumps(job.get("min_experience_years"))
                    + "\n\nVerified candidate extraction (JSON):\n"
                    + _canonical_json(extraction)
                    + "\n\nSkill match table (JSON):\n"
                    + _canonical_json(matches_doc)
                ),
            },
        ],
        EVALUATION_SCHEMA,
        EvaluationResponse,
    )
    evidence, dropped_citations = ground_evaluation(
        evaluation.get("evidence") or [], full_text, pages
    )
    if dropped_citations:
        log.info(
            "Dropped %d unverifiable evaluation citation(s) for application %s.",
            dropped_citations, application.get("id"),
        )
    log.info("Evaluation done for application %s.", application.get("id"))

    evaluation_doc = {
        "summary": evaluation.get("summary"),
        "evidence": evidence,
        "generated_at": _utc_now_iso(),
        "model": env.LLM_MODEL,
        "prompt_version": PROMPT_VERSION,
    }

    # ---- Staleness hashes (see HASH CONTRACT above) -------------------------
    matches_inputs_hash = compute_matches_inputs_hash(
        required_skills,
        application.get("resume_sha256"),
        env.LLM_MODEL,
        PROMPT_VERSION,
    )
    skills_doc = [dict(skill, source="ai") for skill in extraction.get("skills") or []]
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
        "analysis_model": env.LLM_MODEL,
        "analysis_prompt_version": PROMPT_VERSION,
        "matches_inputs_hash": matches_inputs_hash,
        "evaluation_inputs_hash": evaluation_inputs_hash,
        "extracted_at": _utc_now_iso(),
        "resume_text": full_text,
    }
