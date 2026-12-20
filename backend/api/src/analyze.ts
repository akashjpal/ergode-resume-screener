import { Router } from 'express';
import { supabase } from './supabase';
import { asyncHandler } from './middleware';

/**
 * Analysis triggering routes. Mounted at /api (see server.ts), so paths here
 * are the full API paths minus the /api prefix:
 *   POST /api/jobs/:jobId/analyze
 *   POST /api/applications/:id/reanalyze
 *   DELETE /api/applications/:id
 */
const router = Router();

export default router;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Enqueue every application of the job that is ready for analysis
 * (processing_state = 'awaiting_analysis' or 'failed', decided inside the
 * RPC). Returns the number enqueued.
 */
router.post(
  '/jobs/:jobId/analyze',
  asyncHandler(async (req, res) => {
    const jobId = req.params.jobId;
    if (!UUID_RE.test(jobId)) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const { data: job, error: jobError } = await supabase
      .from('jobs')
      .select('id')
      .eq('id', jobId)
      .maybeSingle();

    if (jobError) {
      console.error('analyze job lookup failed:', jobError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const { data: enqueued, error } = await supabase.rpc(
      'enqueue_ready_applications',
      { p_job_id: jobId }
    );

    if (error) {
      console.error('enqueue_ready_applications failed:', error.message);
      res.status(502).json({ error: 'Failed to enqueue analysis' });
      return;
    }

    res.status(200).json({ enqueued: typeof enqueued === 'number' ? enqueued : 0 });
  })
);

/**
 * Re-run analysis for a single application. Only allowed by the RPC when the
 * application is in 'failed' or 'processed' state (and no active
 * processing_jobs row exists) — the RPC raises an exception otherwise, which
 * PostgREST surfaces as error.code 'P0001'. Map that to 409.
 */
router.post(
  '/applications/:id/reanalyze',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    // Only the first arg is passed; p_allowed_states keeps its default
    // ARRAY['failed','processed'] inside the RPC.
    const { error } = await supabase.rpc('enqueue_application', {
      p_application_id: id,
    });

    if (error) {
      if (error.code === 'P0001') {
        res.status(409).json({
          error: 'Application is not in a state that can be re-run',
        });
        return;
      }
      console.error('enqueue_application failed:', error.message);
      res.status(502).json({ error: 'Failed to enqueue re-analysis' });
      return;
    }

    res.status(200).json({ enqueued: 1 });
  })
);

/**
 * Delete an application. Only permitted while it is still
 * 'awaiting_analysis' (never after the worker has picked it up). The Storage
 * object is removed best-effort; storage errors are ignored so the DB row is
 * still deleted.
 */
router.delete(
  '/applications/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const { data: row, error: fetchError } = await supabase
      .from('applications')
      .select('id, processing_state, resume_path')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) {
      console.error('application delete lookup failed:', fetchError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
    if (!row) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    if (row.processing_state !== 'awaiting_analysis') {
      res.status(409).json({
        error: 'Application can only be deleted while awaiting analysis',
      });
      return;
    }

    // Best-effort storage cleanup; ignore errors.
    const { error: storageError } = await supabase.storage
      .from('resumes')
      .remove([row.resume_path]);
    if (storageError) {
      console.warn(
        `could not remove storage object ${row.resume_path}: ${storageError.message}`
      );
    }

    const { error: deleteError } = await supabase
      .from('applications')
      .delete()
      .eq('id', id);

    if (deleteError) {
      console.error('application delete failed:', deleteError.message);
      res.status(500).json({ error: 'Failed to delete application' });
      return;
    }

    res.status(200).json({ ok: true });
  })
);
