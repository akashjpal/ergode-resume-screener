"""Resume analysis pipeline entrypoint for one application.

PDF text is extracted locally, then the 3-step LLM analysis (extraction ->
skill matching -> grounded evaluation) runs as a Google ADK graph Workflow in
worker/adk_workflow.py, with LiteLlm/OpenRouter as the model provider. All
evidence is verified against the PDF text inside the workflow before anything
is persisted.

The staleness hash contract lives in worker/hashing.py (re-exported here for
callers/tools that import from worker.pipeline).
"""

import logging

from worker import env
from worker.adk_workflow import run_analysis_workflow
from worker.extraction import extract_per_page, total_text
from worker.hashing import (
    canonical_json,
    compute_evaluation_inputs_hash,
    compute_matches_inputs_hash,
    normalize_skill,
    utc_now_iso,
)
from worker.prompts import PROMPT_VERSION

# Backwards-compatible aliases (older code/tools use these names).
_canonical_json = canonical_json

log = logging.getLogger(__name__)


def analyze_resume(application, job, pdf_bytes):
    """Run the full 3-step analysis for one application via ADK.

    application: the claimed applications row (dict).
    job: the jobs row (dict, needs 'skills' and 'min_experience_years').
    pdf_bytes: raw resume PDF bytes.

    Returns the payload dict for persist_results().
    """
    pages = extract_per_page(pdf_bytes)
    full_text = total_text(pages)

    required_skills = list(job.get("skills") or [])
    skill_pairs = [
        {"skill_name": s, "normalized_name": normalize_skill(s)}
        for s in required_skills
    ]

    state = {
        "application_id": application.get("id"),
        "resume_sha256": application.get("resume_sha256") or "",
        "resume_text": full_text,
        "pages": pages,
        "required_skills": required_skills,
        "skill_pairs": skill_pairs,
        "min_experience_years": job.get("min_experience_years"),
        "model": env.LLM_MODEL,
        "prompt_version": PROMPT_VERSION,
    }

    return run_analysis_workflow(
        state=state,
        initial_message="Resume text:\n\n" + full_text,
    )
