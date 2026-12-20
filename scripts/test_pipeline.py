"""One-command live test of the AI analysis pipeline — READ-ONLY.

Nothing is persisted: no applications/jobs/processing_jobs rows change, no
queue RPC is called. The only cost is the LLM tokens of a real run.

Run from the repo root (worker venv, PYTHONUTF8=1 on Windows):

  # Fast + free sanity check (~2 s): PDF text extraction, skip-guard
  # decision, and code-first matching against the STORED extraction.
  worker/.venv/Scripts/python.exe scripts/test_pipeline.py --check 551f77b7

  # Full real pipeline (3 LLM calls, ~1-7 min, costs tokens):
  worker/.venv/Scripts/python.exe scripts/test_pipeline.py --run 551f77b7

  # Analyze a local PDF without any DB row at all:
  worker/.venv/Scripts/python.exe scripts/test_pipeline.py --pdf resume.pdf \
      --skills "Python, PostgreSQL" --min-years 2

Application IDs may be given as a unique prefix (e.g. 551f77b7).
"""
import argparse
import logging
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

# WORKER_TRACE=1 -> show every ADK step (node + output). Needs INFO logging.
if os.getenv("WORKER_TRACE", "").strip().lower() not in ("", "0", "false", "no"):
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(message)s")
    for noisy in ("httpx", "openai", "litellm", "LiteLLM"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

from worker import db
from worker.evidence import verify_quote
from worker.extraction import extract_per_page, total_text
from worker.hashing import normalize_skill
from worker.pipeline import analysis_unchanged, analyze_resume


def find_application(prefix):
    rows = db.client().table("applications").select("*").execute().data
    hits = [r for r in rows if r["id"].startswith(prefix)]
    if len(hits) != 1:
        raise SystemExit(
            f"'{prefix}' matched {len(hits)} applications — use a longer prefix."
        )
    return dict(hits[0])


def print_report(payload, job):
    items = payload["matches"]["items"]
    code_matched = [i for i in items if i["explanation"].startswith("Exact skill-name")]
    skills = payload["skills"]
    recomputed = {normalize_skill(s["skill_name"]) for s in skills}
    print("\n" + "=" * 52)
    print("model:", payload["analysis_model"], "| prompt:", payload["analysis_prompt_version"])
    print("T1 normalized_name code-consistent:",
          {s["normalized_name"] for s in skills} == recomputed,
          f"({len(skills)} skills)")
    print("T2 code-matched:", f"{len(code_matched)}/{len(items)}",
          "| order == job order:",
          [i["skill_name"] for i in items] == list(job["skills"]))
    print("T3 statuses:", sorted({i["status"] for i in items}))
    print("matches:", [(i["skill_name"], i["status"]) for i in items])
    print("T4 persisted doc keys:", sorted(payload["matches"].keys()))
    print("profile:", payload["full_name"], "|", payload["current_title"],
          "|", payload["total_experience_years"], "yrs")
    print("summary:", (payload["evaluation"]["summary"] or "")[:400].replace("\n", " "))
    print("hashes:", payload["matches_inputs_hash"][:12],
          payload["evaluation_inputs_hash"][:12])
    print("=" * 52)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", metavar="APP", help="fast free check by app id prefix")
    mode.add_argument("--run", metavar="APP", help="full LLM pipeline by app id prefix (read-only)")
    mode.add_argument("--pdf", metavar="FILE", help="full LLM pipeline on a local PDF (no DB)")
    ap.add_argument("--skills", default="Python, PostgreSQL", help="comma-separated skills for --pdf")
    ap.add_argument("--min-years", type=float, default=2, help="min experience for --pdf")
    args = ap.parse_args()

    if args.check:
        app = find_application(args.check)
        job = db.get_job(app["job_id"])
        pdf = db.download_resume(app["resume_path"])
        pages = extract_per_page(pdf)
        print("app:", app["id"], "| job:", job["title"])
        print("PDF parses:", len(pages), "pages,", len(total_text(pages)), "chars")
        print("skip-guard analysis_unchanged ->", analysis_unchanged(app, job))
        code = __import__("worker.adk_workflow", fromlist=["compute_code_matches"]) \
            .compute_code_matches(
                [{"skill_name": s, "normalized_name": normalize_skill(s)}
                 for s in (job["skills"] or [])],
                app.get("skills") or [],
                total_text(pages), pages,
            )
        print("code-matched vs STORED extraction:",
              [(c["skill_name"], c["status"]) for c in code])
        return

    if args.run:
        app = find_application(args.run)
        job = db.get_job(app["job_id"])
        pdf = db.download_resume(app["resume_path"])
        print("running full pipeline for", app["id"], "(nothing will be persisted)…")
        payload = analyze_resume(app, job, pdf)
        print_report(payload, job)
        return

    # --pdf mode: synthetic application/job, straight from a local file.
    from worker.prompts import PROMPT_VERSION
    pdf = Path(args.pdf).read_bytes()
    pages = extract_per_page(pdf)
    synthetic_job = {"skills": [s.strip() for s in args.skills.split(",") if s.strip()],
                     "min_experience_years": args.min_years}
    synthetic_app = {"id": "local-test", "resume_sha256": "local", "resume_path": ""}
    payload = analyze_resume(synthetic_app, synthetic_job, pdf)
    print("local PDF:", args.pdf, "|", len(pages), "pages | skills:", synthetic_job["skills"])
    print_report(payload, synthetic_job)


if __name__ == "__main__":
    main()
