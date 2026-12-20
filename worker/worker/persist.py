"""Persistence of analysis results and failures, including processing_jobs
bookkeeping (done / requeue-with-backoff / terminal failure).

Note: on a re-run (retry), old analysis results deliberately remain in the
applications row until the final successful update overwrites them.
"""

import logging
from datetime import datetime, timedelta, timezone

from worker import db

log = logging.getLogger(__name__)

MAX_ERROR_CHARS = 500
DEFAULT_MAX_ATTEMPTS = 3
MAX_BACKOFF_SECONDS = 1800


def _readable_error(error):
    """Short, single-line, human-readable message — never a raw traceback."""
    if isinstance(error, BaseException):
        parts = [type(error).__name__]
        message = str(error).strip()
        if message:
            parts.append(message)
        text = ": ".join(parts)
    else:
        text = str(error)
    return " ".join(text.split())[:MAX_ERROR_CHARS]


def persist_results(application_id, payload, queue_job_id):
    """Persist a successful analysis.

    Single applications UPDATE carrying the whole payload plus
    processing_state='processed' and a cleared processing_error, then the
    queue row is marked done. (The two writes are not in one transaction —
    if mark_done fails the queue row would eventually be re-claimed, but the
    analysis result is already durable, which is the safe failure order.)
    """
    update = dict(payload)
    update["processing_state"] = "processed"
    update["processing_error"] = None
    db.update_application(application_id, update)
    if queue_job_id:
        db.mark_done(queue_job_id)
    log.info("Application %s persisted as processed.", application_id)


def persist_failure(application_id, error, queue_job_id):
    """Persist a failed analysis attempt.

    - attempts < max_attempts: requeue the processing_jobs row with
      run_after = now() + min(2**attempts * 60, 1800)s and put the
      application back to 'queued'.
    - otherwise: terminal failure — queue row 'failed', application
      'failed' with a readable (never traceback) processing_error truncated
      to 500 chars.
    """
    message = _readable_error(error)

    if queue_job_id:
        queue_row = db.get_queue_job(queue_job_id)
        attempts = int((queue_row or {}).get("attempts") or 0)
        max_attempts = int((queue_row or {}).get("max_attempts") or DEFAULT_MAX_ATTEMPTS)

        if attempts < max_attempts:
            backoff = min((2 ** attempts) * 60, MAX_BACKOFF_SECONDS)
            run_after = (
                datetime.now(timezone.utc) + timedelta(seconds=backoff)
            ).isoformat()
            try:
                db.update_queue_job(queue_job_id, {
                    "state": "queued",
                    "run_after": run_after,
                    "last_error": message,
                    "locked_at": None,
                    "locked_by": None,
                })
                db.update_application(
                    application_id, {"processing_state": "queued"}
                )
                log.info(
                    "Application %s failed (attempt %d/%d) — requeued with %ds backoff: %s",
                    application_id, attempts, max_attempts, backoff, message,
                )
                return
            except Exception:
                log.exception(
                    "Could not requeue application %s; falling back to terminal failure.",
                    application_id,
                )

        db.mark_failed(queue_job_id, message)

    db.update_application(application_id, {
        "processing_state": "failed",
        "processing_error": message,
    })
    log.error("Application %s failed: %s", application_id, message)
