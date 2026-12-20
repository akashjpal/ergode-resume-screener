"""Worker entrypoint — run as:  python -m worker.main

Loop: claim a queued job via the claim_processing_job RPC (3s poll when the
queue is empty), download the resume, run the 3-call analysis pipeline, and
persist the results. Any failure is recorded via persist_failure (which
handles retry/backoff vs terminal failure). SIGINT/SIGTERM shut the worker
down cleanly with exit code 0.
"""

import logging
import signal
import sys
import time
import uuid

from worker import db
from worker.extraction import ScannedPdfError
from worker.llm import LLMError
from worker.persist import persist_failure, persist_results
from worker.pipeline import analyze_resume, analysis_unchanged

POLL_SECONDS = 3

log = logging.getLogger("worker")


def _process_application(application, worker_id):
    """Analyze one claimed application, persisting the outcome either way."""
    application_id = application.get("id")

    # The claim RPC returns only the applications row; look up the queue row
    # this worker holds (may be None — bookkeeping degrades gracefully).
    queue_job = db.find_queue_job(application_id, worker_id)
    queue_job_id = queue_job.get("id") if queue_job else None
    if not queue_job_id:
        log.warning(
            "No processing_jobs row found for application %s; "
            "persisting without queue bookkeeping.",
            application_id,
        )

    try:
        resume_bytes = db.download_resume(application["resume_path"])
        job = db.get_job(application["job_id"])
        if job is None:
            raise RuntimeError(f"Job {application.get('job_id')} not found.")
        if analysis_unchanged(application, job):
            # Same required skills + same resume file + same model/prompt +
            # unedited extracted data: the stored analysis IS the answer.
            # Keep it and finish instantly instead of re-deriving it.
            log.info(
                "Application %s unchanged since last analysis — keeping "
                "existing results.", application_id,
            )
            persist_results(application_id, {}, queue_job_id)
            return
        payload = analyze_resume(application, job, resume_bytes)
        persist_results(application_id, payload, queue_job_id)
        log.info("Application %s analyzed successfully.", application_id)
    except (ScannedPdfError, LLMError) as exc:
        log.error("Application %s failed: %s", application_id, exc)
        persist_failure(application_id, exc, queue_job_id)
    except Exception as exc:  # noqa: BLE001 — worker must survive anything
        log.exception("Application %s failed unexpectedly.", application_id)
        persist_failure(application_id, exc, queue_job_id)


def main():
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
    )

    worker_id = str(uuid.uuid4())
    log.info("Resume worker started (worker_id=%s)", worker_id)

    stopping = {"flag": False}

    def _handle_signal(signum, _frame):
        log.info("Received signal %s — shutting down cleanly.", signum)
        stopping["flag"] = True

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    try:
        while not stopping["flag"]:
            try:
                application = db.claim_job(worker_id)
            except Exception:
                log.exception("Claim failed — retrying in %ss.", POLL_SECONDS)
                time.sleep(POLL_SECONDS)
                continue

            if not application:
                time.sleep(POLL_SECONDS)
                continue

            _process_application(application, worker_id)
    except KeyboardInterrupt:
        log.info("Interrupted — shutting down cleanly.")
    finally:
        log.info("Worker stopped (worker_id=%s).", worker_id)
    sys.exit(0)


if __name__ == "__main__":
    main()
