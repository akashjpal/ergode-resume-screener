import { Router } from 'express';
import { z } from 'zod';
import { supabase } from './supabase';
import { asyncHandler } from './middleware';
import type { JobRow, ProcessingState, ResumeCounts } from './types';

const router = Router();

export default router;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_SKILLS = 30;
const PROCESSING_STATES: ProcessingState[] = [
  'awaiting_analysis',
  'queued',
  'processing',
  'processed',
  'failed',
];

/**
 * Clean an incoming skills array: trim each entry, collapse whitespace,
 * drop empties, dedupe case-insensitively keeping the first spelling,
 * and reject lists larger than the cap.
 */
export function cleanSkills(
  raw: string[]
): { skills: string[]; error?: string } {
  const seen = new Set<string>();
  const skills: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const display = entry.trim().replace(/\s+/g, ' ');
    if (display === '') continue;
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    skills.push(display);
  }
  if (skills.length > MAX_SKILLS) {
    return { skills, error: `Too many skills: maximum is ${MAX_SKILLS}` };
  }
  return { skills };
}

/**
 * Create requires every field: all profile fields non-empty, a whole-number
 * minimum experience >= 0, and at least one required skill.
 */
const createJobSchema = z.object({
  title: z
    .string({ required_error: 'Title is required' })
    .trim()
    .min(1, 'Title is required'),
  department: z
    .string({ required_error: 'Department is required' })
    .trim()
    .min(1, 'Department is required'),
  location: z
    .string({ required_error: 'Location is required' })
    .trim()
    .min(1, 'Location is required'),
  description: z
    .string({ required_error: 'Description is required' })
    .trim()
    .min(1, 'Description is required'),
  min_experience_years: z
    .number({
      required_error: 'Minimum experience is required',
      invalid_type_error: 'Minimum experience must be a number',
    })
    .int('Minimum experience must be a whole number')
    .min(0, 'Minimum experience must be 0 or more'),
  skills: z
    .array(z.string(), {
      required_error: 'At least one required skill is required',
    })
    .min(1, 'At least one required skill is required'),
});

const updateJobSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required'),
    department: z.string().trim(),
    location: z.string().trim(),
    description: z.string(),
    min_experience_years: z.number().int().min(0),
    skills: z.array(z.string()),
  })
  .partial();

/** Empty update payloads rejected explicitly for clarity. */
function hasUpdateFields(data: Record<string, unknown>): boolean {
  return Object.keys(data).length > 0;
}

/**
 * Fetch per-state resume counts for the given jobs and attach them as
 * `resume_counts`: {awaiting_analysis, queued, processing, processed, failed}.
 */
async function withResumeCounts(
  jobs: JobRow[]
): Promise<(JobRow & { resume_counts: ResumeCounts })[]> {
  const counts = new Map<string, ResumeCounts>();
  for (const job of jobs) {
    counts.set(
      job.id,
      Object.fromEntries(PROCESSING_STATES.map((s) => [s, 0])) as ResumeCounts
    );
  }

  const ids = jobs.map((j) => j.id);
  if (ids.length > 0) {
    const { data, error } = await supabase
      .from('applications')
      .select('job_id, processing_state')
      .in('job_id', ids);

    if (error) {
      console.error('resume count query failed:', error.message);
      // Counts are supplementary; return jobs with zeroed counts on failure.
    } else if (data) {
      for (const row of data as {
        job_id: string;
        processing_state: ProcessingState;
      }[]) {
        const bucket = counts.get(row.job_id);
        if (bucket && row.processing_state in bucket) {
          bucket[row.processing_state] += 1;
        }
      }
    }
  }

  return jobs.map((job) => ({
    ...job,
    resume_counts: counts.get(job.id)!,
  }));
}

router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const { data, error } = await supabase
      .from('jobs')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('list jobs failed:', error.message);
      res.status(500).json({ error: 'Failed to list jobs' });
      return;
    }

    res.status(200).json(await withResumeCounts((data ?? []) as JobRow[]));
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const { data, error } = await supabase
      .from('jobs')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      console.error('get job failed:', error.message);
      res.status(500).json({ error: 'Failed to fetch job' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const [job] = await withResumeCounts([data as JobRow]);
    res.status(200).json(job);
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const parsed = createJobSchema.safeParse(req.body);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => issue.message)
        .join('; ');
      res.status(400).json({ error: `Invalid job: ${details}` });
      return;
    }

    const cleaned = cleanSkills(parsed.data.skills);
    if (cleaned.error) {
      res.status(400).json({ error: cleaned.error });
      return;
    }
    if (cleaned.skills.length === 0) {
      res.status(400).json({
        error: 'Invalid job: At least one required skill is required',
      });
      return;
    }

    const { data, error } = await supabase
      .from('jobs')
      .insert({
        title: parsed.data.title,
        department: parsed.data.department || null,
        location: parsed.data.location || null,
        description: parsed.data.description || null,
        min_experience_years: parsed.data.min_experience_years ?? null,
        skills: cleaned.skills,
        created_by: req.user!.id,
      })
      .select()
      .single();

    if (error) {
      console.error('create job failed:', error.message);
      res.status(500).json({ error: 'Failed to create job' });
      return;
    }

    res.status(201).json(data);
  })
);

router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const parsed = updateJobSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid job update payload' });
      return;
    }
    if (!hasUpdateFields(parsed.data)) {
      res.status(400).json({ error: 'No fields to update' });
      return;
    }

    const update: Record<string, unknown> = {};
    if (parsed.data.title !== undefined) {
      if (parsed.data.title.trim() === '') {
        res.status(400).json({ error: 'Title cannot be empty' });
        return;
      }
      update.title = parsed.data.title;
    }
    if (parsed.data.department !== undefined) update.department = parsed.data.department || null;
    if (parsed.data.location !== undefined) update.location = parsed.data.location || null;
    if (parsed.data.description !== undefined) update.description = parsed.data.description || null;
    if (parsed.data.min_experience_years !== undefined) {
      update.min_experience_years = parsed.data.min_experience_years;
    }
    if (parsed.data.skills !== undefined) {
      const cleaned = cleanSkills(parsed.data.skills);
      if (cleaned.error) {
        res.status(400).json({ error: cleaned.error });
        return;
      }
      update.skills = cleaned.skills;
    }

    const { data, error } = await supabase
      .from('jobs')
      .update(update)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.error('update job failed:', error.message);
      res.status(500).json({ error: 'Failed to update job' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    res.status(200).json(data);
  })
);

router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    // Soft close: never delete the job row (applications reference it).
    const { data, error } = await supabase
      .from('jobs')
      .update({ is_open: false })
      .eq('id', id)
      .select('id')
      .single();

    if (error) {
      console.error('close job failed:', error.message);
      res.status(500).json({ error: 'Failed to close job' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    res.status(200).json({ ok: true });
  })
);
