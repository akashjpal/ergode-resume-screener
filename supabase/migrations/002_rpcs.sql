-- ============================================================
-- 002_rpcs.sql — Phase P1, Step 1.2
-- SECURITY DEFINER RPCs for enqueueing and claiming work.
-- All three bypass RLS (service role calls them via the server SDKs).
-- ============================================================

-- ------------------------------------------------------------
-- enqueue_ready_applications(p_job_id)
--   Atomically moves ALL of a job's awaiting_analysis applications
--   to 'queued' and inserts one processing_jobs row per application,
--   in a single statement (data-modifying CTE). Idempotent: a second
--   call for the same job matches zero rows and returns 0.
--   Returns: number of applications enqueued.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION enqueue_ready_applications(p_job_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  WITH moved AS (
    UPDATE applications
       SET processing_state = 'queued',
           processing_error = NULL,
           updated_at       = now()
     WHERE job_id = p_job_id
       AND processing_state = 'awaiting_analysis'
    RETURNING id
  )
  INSERT INTO processing_jobs (application_id, job_type, state, run_after)
  SELECT id, 'analyze_resume', 'queued', now()
    FROM moved;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ------------------------------------------------------------
-- claim_processing_job(p_worker_id)
--   Fair, safe claim for a pool of workers: picks the oldest queued
--   job whose run_after is due, using FOR UPDATE SKIP LOCKED so
--   concurrent workers never grab the same row. Marks it 'processing',
--   stamps the lock, increments attempts, and returns the joined
--   applications row (all the data the worker needs for analysis).
--   Returns: zero rows when the queue is empty.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION claim_processing_job(p_worker_id text)
RETURNS SETOF applications
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_job processing_jobs%ROWTYPE;
BEGIN
  SELECT * INTO v_job
    FROM processing_jobs
   WHERE state = 'queued'
     AND run_after <= now()
   ORDER BY created_at, id
   LIMIT 1
   FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE processing_jobs
     SET state      = 'processing',
         locked_at  = now(),
         locked_by  = p_worker_id,
         attempts   = attempts + 1,
         updated_at = now()
   WHERE id = v_job.id;

  -- Keep the application's denormalized status in sync with the queue.
  UPDATE applications
     SET processing_state = 'processing',
         updated_at       = now()
   WHERE id = v_job.application_id;

  RETURN QUERY
    SELECT a.*
      FROM applications a
     WHERE a.id = v_job.application_id;
END;
$$;

-- ------------------------------------------------------------
-- enqueue_application(p_application_id, p_allowed_states)
--   Single-application Retry / Re-run. Same atomic pattern as the
--   batch RPC. Rejects if an active job already exists (the partial
--   unique index is the hard backstop) or if the application is not
--   in an allowed state. Defaults cover failed + processed rows,
--   matching the API's reanalyze rule; awaiting_analysis rows are
--   never re-enqueued.
--   Returns: 1 on success (0/exception otherwise).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION enqueue_application(
  p_application_id  uuid,
  p_allowed_states  text[] DEFAULT ARRAY['failed', 'processed']::text[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_app_id uuid;
BEGIN
  IF EXISTS (
    SELECT 1 FROM processing_jobs
     WHERE application_id = p_application_id
       AND state IN ('queued', 'processing')
  ) THEN
    RAISE EXCEPTION 'Active job already exists for application %', p_application_id;
  END IF;

  UPDATE applications
     SET processing_state = 'queued',
         processing_error = NULL,
         updated_at       = now()
   WHERE id = p_application_id
     AND processing_state = ANY (p_allowed_states)
  RETURNING id INTO v_app_id;

  IF v_app_id IS NULL THEN
    RAISE EXCEPTION 'Application % not found or state not allowed', p_application_id;
  END IF;

  INSERT INTO processing_jobs (application_id, job_type, state, run_after)
  VALUES (v_app_id, 'analyze_resume', 'queued', now());

  RETURN 1;
END;
$$;
