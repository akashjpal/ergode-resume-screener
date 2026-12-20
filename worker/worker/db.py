"""Supabase access layer for the worker (service_role secret key, RLS bypassed).

Tables touched:
- processing_jobs  — durable work queue (claim RPC + done/failure bookkeeping)
- applications     — the resume row being analyzed
- jobs             — the posting (required skills, min experience)
- Storage bucket   — private 'resumes' bucket holding resumes/{id}.pdf
"""

import logging

from supabase import create_client

from worker import env

log = logging.getLogger(__name__)

QUEUE_TABLE = "processing_jobs"
RESUME_BUCKET = "resumes"

_client = None


def client():
    """Lazily-created shared Supabase client authenticated with the secret key."""
    global _client
    if _client is None:
        _client = create_client(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY)
    return _client


def claim_job(worker_id):
    """Atomically claim the oldest due queued job.

    Calls the Postgres RPC claim_processing_job(p_worker_id), which uses
    FOR UPDATE SKIP LOCKED, marks the queue row 'processing', increments
    attempts and returns the joined applications row.

    Returns the application row as a dict, or None when the queue is empty
    (the RPC returns an empty result, which the SDK surfaces as {} / []).
    """
    response = client().rpc("claim_processing_job", {"p_worker_id": worker_id}).execute()
    data = response.data
    if not data:
        return None
    if isinstance(data, list):
        return dict(data[0]) if data else None
    return dict(data)


def get_job(job_id):
    """Fetch the job-posting row (required skills + minimum experience)."""
    response = (
        client()
        .table("jobs")
        .select("id, title, skills, min_experience_years")
        .eq("id", job_id)
        .limit(1)
        .execute()
    )
    rows = response.data or []
    return dict(rows[0]) if rows else None


def find_queue_job(application_id, worker_id):
    """Locate the processing_jobs row this worker currently holds.

    claim_processing_job() returns only the applications row, so the queue
    row is found by (application_id, state='processing', locked_by=worker_id).
    This is unambiguous: the partial unique index guarantees at most one
    active (queued/processing) job per application, and the claim RPC is the
    only thing that moves a row to 'processing' with our worker_id stamp.

    Returns the queue row as a dict, or None (lookup failures are logged and
    swallowed so analysis can still proceed; queue bookkeeping then degrades).
    """
    try:
        response = (
            client()
            .table(QUEUE_TABLE)
            .select("*")
            .eq("application_id", application_id)
            .eq("state", "processing")
            .eq("locked_by", worker_id)
            .order("locked_at", desc=True)
            .limit(1)
            .execute()
        )
        rows = response.data or []
        return dict(rows[0]) if rows else None
    except Exception:
        log.exception(
            "Could not look up processing_jobs row for application %s", application_id
        )
        return None


def get_queue_job(queue_job_id):
    """Fetch a processing_jobs row by id, or None."""
    response = (
        client()
        .table(QUEUE_TABLE)
        .select("*")
        .eq("id", queue_job_id)
        .limit(1)
        .execute()
    )
    rows = response.data or []
    return dict(rows[0]) if rows else None


def update_queue_job(queue_job_id, payload):
    """Update a processing_jobs row with the given payload dict."""
    client().table(QUEUE_TABLE).update(payload).eq("id", queue_job_id).execute()


def mark_done(queue_job_id):
    """Mark the queue row done after a successful analysis."""
    update_queue_job(queue_job_id, {"state": "done"})


def mark_failed(queue_job_id, error):
    """Mark the queue row terminally failed with a readable error.

    The retry-vs-terminal decision (and backoff scheduling) lives in
    persist.persist_failure, which owns the full failure path.
    """
    update_queue_job(queue_job_id, {"state": "failed", "last_error": error})


def download_resume(resume_path):
    """Download the resume file as bytes from the private 'resumes' bucket.

    resume_path is the Storage key (e.g. 'resumes/{id}.pdf'); the bucket
    prefix is stripped when present so the key stays bucket-relative.
    """
    path = str(resume_path)
    prefix = RESUME_BUCKET + "/"
    if path.startswith(prefix):
        path = path[len(prefix):]
    data = client().storage.from_(RESUME_BUCKET).download(path)
    if isinstance(data, str):  # defensive: some SDK versions return str
        return data.encode("utf-8")
    return data


def update_application(application_id, payload):
    """Update the applications row with the given payload dict."""
    client().table("applications").update(payload).eq("id", application_id).execute()
