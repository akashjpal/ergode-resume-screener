"""One-off backfill: migrate staleness hashes from the old insertion-order
JSON contract to the new canonical (sorted-key) JSON contract.

Run from the repo root with the worker venv:

    worker\\.venv\\Scripts\\python.exe scripts\\backfill_hashes.py

No LLM calls. For every processed application:

1. matches_inputs_hash: recomputed from the job's current skills, the
   application's resume_sha256, and the model / prompt_version stored on the
   matches document (falling back to analysis_model / analysis_prompt_version).
   The new canonical hash is only written when the OLD-format hash recomputed
   from those same inputs matches the stored hash (i.e. inputs really are
   unchanged). If the stored hash differs, the application is genuinely stale
   (job requirements or model/prompt changed) and the stored hash is kept so
   the stale flag is preserved.

2. evaluation_inputs_hash: recomputed from the new matches_inputs_hash and the
   stored skills / experience documents. Written only when the stored hash
   matches the OLD-format hash reconstructed from the stored documents
   (untouched since analysis) — or when it is already the new canonical hash.
   Otherwise the stored hash is left alone so genuine staleness (HR edits to
   skills/experience) is preserved.

After running, untouched processed applications report matches_stale=false
and evaluation_stale=false in the API; edited/stale ones stay stale.
"""

import hashlib
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
# The worker package lives at worker/worker; put worker/ on sys.path so
# `import worker` resolves to the inner package (not the outer folder).
WORKER_DIR = REPO_ROOT / "worker"
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from worker.db import client  # noqa: E402
from worker.pipeline import (  # noqa: E402
    compute_evaluation_inputs_hash,
    compute_matches_inputs_hash,
    normalize_skill,
)

# Original Pydantic field order used by the old insertion-order contract.
AI_SKILL_KEY_ORDER = (
    "skill_name",
    "normalized_name",
    "evidence_quote",
    "evidence_section",
    "evidence_page",
    "source",
)
EXPERIENCE_KEY_ORDER = ("title", "company", "start_date", "end_date", "summary")


def _old_canonical_json(obj):
    """Old contract: compact, raw UTF-8, insertion key order (no sort_keys)."""
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def _sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _old_matches_inputs_hash(required_skills, resume_sha256, model, prompt_version):
    normalized = sorted({normalize_skill(s) for s in (required_skills or [])})
    payload = {
        "skills": normalized,
        "resume_sha256": resume_sha256,
        "prompt_version": prompt_version,
        "model": model,
    }
    return _sha256(_old_canonical_json(payload))


def _reorder(doc, key_order):
    if not isinstance(doc, dict):
        return doc
    out = {k: doc[k] for k in key_order if k in doc}
    for k, v in doc.items():
        if k not in out:
            out[k] = v
    return out


def _old_docs(skills_doc, experience_doc):
    """Reconstruct the docs in the key order the worker wrote originally
    (Postgres JSONB reorders keys, so the stored order cannot be used)."""
    skills = (
        [_reorder(item, AI_SKILL_KEY_ORDER) for item in skills_doc]
        if isinstance(skills_doc, list)
        else skills_doc
    )
    experience = (
        [_reorder(item, EXPERIENCE_KEY_ORDER) for item in experience_doc]
        if isinstance(experience_doc, list)
        else experience_doc
    )
    return skills, experience


def _old_evaluation_inputs_hash(matches_hash, skills_doc, experience_doc):
    skills, experience = _old_docs(skills_doc, experience_doc)
    payload = {
        "matches_inputs_hash": matches_hash,
        "skills": skills,
        "experience": experience,
    }
    return _sha256(_old_canonical_json(payload))


def _job_skill_set(skills):
    return sorted({normalize_skill(s) for s in (skills or [])})


def _derived_flags(app, job_skills, matches_hash, eval_hash):
    """Mirror of backend/api/src/staleness.ts deriveStaleReasons."""
    matches_doc = app.get("matches")
    matches_stale = bool(
        matches_doc is not None
        and app.get("matches_inputs_hash")
        and matches_hash != app.get("matches_inputs_hash")
    )

    job_requirements_changed = False
    if matches_doc is not None and isinstance(matches_doc.get("items"), list):
        stored = sorted(
            {
                item.get("normalized_name")
                for item in matches_doc["items"]
                if isinstance(item, dict)
                and isinstance(item.get("normalized_name"), str)
                and item.get("normalized_name")
            }
        )
        job_set = sorted(set(_job_skill_set(job_skills)))
        job_requirements_changed = stored != job_set

    evaluation = app.get("evaluation")
    evaluation_stale = bool(
        evaluation is not None
        and app.get("evaluation_inputs_hash")
        and eval_hash != app.get("evaluation_inputs_hash")
    )

    reasons = []
    if job_requirements_changed:
        reasons.append("job requirements changed")
    if matches_stale and not job_requirements_changed:
        reasons.append("analysis inputs changed")
    if evaluation_stale:
        reasons.append("extracted skills or experience changed since analysis")
    return matches_stale, evaluation_stale, reasons


def main():
    db = client()

    jobs_resp = db.table("jobs").select("id, skills").execute()
    job_skills = {row["id"]: row.get("skills") or [] for row in jobs_resp.data or []}

    apps_resp = (
        db.table("applications")
        .select(
            "id, job_id, resume_sha256, skills, experience, matches, evaluation, "
            "matches_inputs_hash, evaluation_inputs_hash, analysis_model, "
            "analysis_prompt_version, processing_state, full_name, hr_edited_fields"
        )
        .eq("processing_state", "processed")
        .execute()
    )
    rows = apps_resp.data or []
    print(f"Found {len(rows)} processed application(s).")

    updated = 0
    for app in rows:
        app_id = app["id"]
        job_skill_list = job_skills.get(app["job_id"], [])
        matches_doc = app.get("matches") or {}
        model = matches_doc.get("model") or app.get("analysis_model") or ""
        prompt_version = matches_doc.get("prompt_version") or app.get("analysis_prompt_version") or ""
        resume_sha = app.get("resume_sha256") or ""

        new_matches = compute_matches_inputs_hash(job_skill_list, resume_sha, model, prompt_version)
        old_matches = _old_matches_inputs_hash(job_skill_list, resume_sha, model, prompt_version)

        stored_matches = app.get("matches_inputs_hash")
        stored_eval = app.get("evaluation_inputs_hash")

        # --- matches hash target ---
        if stored_matches == new_matches:
            matches_target = stored_matches
        elif stored_matches == old_matches:
            matches_target = new_matches
        else:
            # Inputs changed since analysis (job requirements / model / prompt):
            # keep the stored hash so the stale flag is preserved.
            matches_target = stored_matches

        new_eval = compute_evaluation_inputs_hash(
            matches_target, app.get("skills"), app.get("experience")
        )
        old_eval = _old_evaluation_inputs_hash(
            stored_matches, app.get("skills"), app.get("experience")
        )

        # --- evaluation hash target ---
        if stored_eval == new_eval:
            eval_target = stored_eval
        elif stored_eval == old_eval and matches_target == stored_matches:
            # Untouched since analysis and matches hash migrated (or matches
            # itself is stale, in which case keeping old eval keeps it stale).
            eval_target = new_eval if matches_target == new_matches else stored_eval
        else:
            # HR edited skills/experience (or unknown legacy value): keep the
            # stored hash so evaluation_stale stays true.
            eval_target = stored_eval

        if matches_target != stored_matches or eval_target != stored_eval:
            db.table("applications").update(
                {
                    "matches_inputs_hash": matches_target,
                    "evaluation_inputs_hash": eval_target,
                }
            ).eq("id", app_id).execute()
            updated += 1

        # Flags as the API will report them after this run: compare the new
        # canonical hashes recomputed from current data against stored values.
        patched = dict(app)
        patched["matches_inputs_hash"] = matches_target
        patched["evaluation_inputs_hash"] = eval_target
        expected_eval = compute_evaluation_inputs_hash(
            matches_target, app.get("skills"), app.get("experience")
        )
        flags = _derived_flags(patched, job_skill_list, new_matches, expected_eval)

        print(
            f"- {app_id} ({app.get('full_name') or '?'}) edited={app.get('hr_edited_fields') or []}: "
            f"matches {str(stored_matches)[:8]} -> {str(matches_target)[:8]}, "
            f"eval {str(stored_eval)[:8]} -> {str(eval_target)[:8]}"
        )
        print(f"    flags: matches_stale={flags[0]} evaluation_stale={flags[1]} reasons={flags[2]}")

    print(f"Updated {updated} application(s).")


if __name__ == "__main__":
    main()
