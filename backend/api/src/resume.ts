import { Router } from 'express';
import { supabase } from './supabase';
import { asyncHandler } from './middleware';

const router = Router();

export default router;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESUME_BUCKET = 'resumes';

/**
 * GET /api/applications/:id/resume — stream the stored PDF back inline.
 */
router.get(
  '/:id/resume',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const { data: row, error: fetchError } = await supabase
      .from('applications')
      .select('id, resume_path, resume_filename')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) {
      console.error('resume fetch lookup failed:', fetchError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
    if (!row) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const { data: blob, error: downloadError } = await supabase.storage
      .from(RESUME_BUCKET)
      .download(row.resume_path);

    if (downloadError || !blob) {
      console.error(
        `resume download failed for ${row.resume_path}:`,
        downloadError?.message
      );
      res.status(404).json({ error: 'Resume file not found' });
      return;
    }

    let bytes: Buffer;
    try {
      bytes = Buffer.from(await blob.arrayBuffer());
    } catch (err) {
      console.error('resume blob read failed:', err);
      res.status(502).json({ error: 'Failed to read resume file' });
      return;
    }

    // Header value must be ASCII-safe; strip quotes/control chars from the
    // user-supplied filename.
    const safeFilename =
      row.resume_filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'") ||
      'resume.pdf';

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${safeFilename}"`
    );
    res.status(200).send(bytes);
  })
);
