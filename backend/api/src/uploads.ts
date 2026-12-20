import { Router } from 'express';
import { createHash, randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { supabase } from './supabase';
import { asyncHandler } from './middleware';

const router = Router();

export default router;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const RESUME_BUCKET = 'resumes';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SIZE_BYTES, files: 1 },
});

/** Multer-specific errors (e.g. file too large) become 400s, never 500 HTML. */
function multerErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ error: 'File exceeds the 10 MB size limit' });
      return;
    }
    res.status(400).json({ error: `Upload rejected: ${err.code}` });
    return;
  }
  next(err);
}

/**
 * POST /api/jobs/:jobId/resumes — upload ONE PDF resume for a job.
 *
 * Pipeline: validate job (exists + open) -> validate the file is a PDF
 * (mimetype OR .pdf extension, plus %PDF- magic bytes) -> size cap (multer
 * limit + explicit check) -> sha256 -> INSERT applications row -> upload the
 * buffer to Storage bucket 'resumes' at resumes/<uuid>.pdf (delete the row on
 * storage failure) -> 201 with the application row.
 *
 * NOTE: no processing_jobs row is created here. The worker claims work via
 * enqueue RPCs (see analyze.ts).
 */
router.post(
  '/:jobId/resumes',
  upload.single('file'),
  multerErrorHandler,
  asyncHandler(async (req, res) => {
    const jobId = req.params.jobId;
    if (!UUID_RE.test(jobId)) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    // --- job validation ---
    const { data: job, error: jobError } = await supabase
      .from('jobs')
      .select('id, is_open')
      .eq('id', jobId)
      .maybeSingle();

    if (jobError) {
      console.error('resume upload job lookup failed:', jobError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    if (!job.is_open) {
      res.status(400).json({ error: 'This job is closed and no longer accepts applications' });
      return;
    }

    // --- file validation ---
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'No file uploaded. Send multipart/form-data with a "file" field containing one PDF.' });
      return;
    }

    const looksLikePdfByName = file.originalname.toLowerCase().endsWith('.pdf');
    const looksLikePdfByMime = (file.mimetype || '').includes('application/pdf');
    if (!looksLikePdfByMime && !looksLikePdfByName) {
      res.status(400).json({ error: 'Only PDF files are accepted' });
      return;
    }

    const magicBytes = file.buffer.subarray(0, 5).toString('latin1');
    if (magicBytes !== '%PDF-') {
      res.status(400).json({ error: 'File is not a valid PDF (missing %PDF- header)' });
      return;
    }

    if (file.size > MAX_SIZE_BYTES) {
      res.status(400).json({ error: 'File exceeds the 10 MB size limit' });
      return;
    }

    const resumeSha256 = createHash('sha256').update(file.buffer).digest('hex');

    // --- record application, then store file (rollback on storage failure) ---
    const applicationId = randomUUID();
    const resumePath = `resumes/${applicationId}.pdf`;

    const { data: application, error: insertError } = await supabase
      .from('applications')
      .insert({
        id: applicationId,
        job_id: jobId,
        resume_path: resumePath,
        resume_filename: file.originalname,
        resume_size_bytes: file.size,
        resume_sha256: resumeSha256,
        processing_state: 'awaiting_analysis',
        review_status: 'new',
      })
      .select()
      .single();

    if (insertError || !application) {
      console.error('application insert failed:', insertError?.message);
      res.status(500).json({ error: 'Failed to record application' });
      return;
    }

    const { error: storageError } = await supabase.storage
      .from(RESUME_BUCKET)
      .upload(resumePath, file.buffer, { contentType: 'application/pdf' });

    if (storageError) {
      console.error('resume storage upload failed:', storageError.message);
      // Roll back the applications row so no orphan record points at a
      // missing object.
      await supabase.from('applications').delete().eq('id', applicationId);
      res.status(502).json({ error: 'Failed to store file' });
      return;
    }

    res.status(201).json(application);
  })
);
