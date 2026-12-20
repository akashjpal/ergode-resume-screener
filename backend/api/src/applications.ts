import { Router } from 'express';
import { z } from 'zod';
import { supabase } from './supabase';
import { asyncHandler } from './middleware';
import { normalizeSkill, stalenessFor } from './staleness';
import type {
  ApplicationRow,
  JobRow,
  JobSummary,
  SkillObject,
  Staleness,
} from './types';

const router = Router();

export default router;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Column lists. resume_text is NEVER selected for API responses — it is a
 * large document only the Python worker consumes.
 */
const LIST_COLUMNS =
  'id, job_id, resume_path, resume_filename, resume_size_bytes, resume_sha256, ' +
  'processing_state, processing_error, review_status, full_name, email, phone, ' +
  'location, links, current_title, total_experience_years, skills, experience, ' +
  'matches, evaluation, hr_edited_fields, matches_inputs_hash, ' +
  'evaluation_inputs_hash, analysis_model, analysis_prompt_version, ' +
  'extracted_at, created_at, updated_at';

const DETAIL_COLUMNS =
  'id, job_id, resume_path, resume_filename, resume_size_bytes, resume_sha256, ' +
  'processing_state, processing_error, review_status, full_name, email, phone, ' +
  'location, links, current_title, total_experience_years, skills, experience, ' +
  'matches, evaluation, hr_edited_fields, matches_inputs_hash, ' +
  'evaluation_inputs_hash, analysis_model, analysis_prompt_version, ' +
  'extracted_at, created_at, updated_at';

const JOB_SUMMARY_COLUMNS = 'id, title, skills, min_experience_years';

const REVIEW_STATUSES = [
  'new',
  'in_review',
  'shortlisted',
  'interview',
  'rejected',
  'hired',
] as const;

/** Attach staleness flags to a list of application rows. */
async function withStaleness(
  rows: ApplicationRow[]
): Promise<(ApplicationRow & Staleness)[]> {
  const jobIds = [...new Set(rows.map((r) => r.job_id))];
  const jobMap = new Map<string, Pick<JobRow, 'skills'>>();

  if (jobIds.length > 0) {
    const { data: jobs, error } = await supabase
      .from('jobs')
      .select('id, skills')
      .in('id', jobIds);
    if (error) {
      console.error('staleness job fetch failed:', error.message);
    } else {
      for (const job of (jobs ?? []) as Pick<JobRow, 'id' | 'skills'>[]) {
        jobMap.set(job.id, job);
      }
    }
  }

  return rows.map((row) => {
    const derived = stalenessFor(row, jobMap.get(row.job_id) ?? null);
    return { ...row, ...derived };
  });
}

async function fetchJobSummary(
  jobId: string
): Promise<JobSummary | null> {
  const { data, error } = await supabase
    .from('jobs')
    .select(JOB_SUMMARY_COLUMNS)
    .eq('id', jobId)
    .maybeSingle();
  if (error) {
    console.error('job summary fetch failed:', error.message);
    return null;
  }
  return (data as JobSummary) ?? null;
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const jobId = req.query.job_id;
    const skill = req.query.skill;
    const reviewStatus = req.query.review_status;
    const processingState = req.query.processing_state;
    const q = req.query.q;

    for (const [name, value] of [
      ['job_id', jobId],
      ['review_status', reviewStatus],
      ['processing_state', processingState],
    ] as const) {
      if (value !== undefined && typeof value !== 'string') {
        res.status(400).json({ error: `Invalid ${name} parameter` });
        return;
      }
    }
    for (const [name, value] of [
      ['skill', skill],
      ['q', q],
    ] as const) {
      if (value !== undefined && typeof value !== 'string') {
        res.status(400).json({ error: `Invalid ${name} parameter` });
        return;
      }
    }

    let query = supabase
      .from('applications')
      .select(LIST_COLUMNS)
      .order('created_at', { ascending: false });

    if (typeof jobId === 'string' && jobId !== '') {
      if (!UUID_RE.test(jobId)) {
        res.status(400).json({ error: 'Invalid job_id parameter' });
        return;
      }
      query = query.eq('job_id', jobId);
    }
    if (typeof skill === 'string' && skill !== '') {
      // jsonb containment: skills @> [{"normalized_name": "..."}].
      // Pass a JSON string: supabase-js serializes JS arrays as Postgres
      // array syntax (cs.{...}) which is invalid JSON for a jsonb column.
      const normalized = normalizeSkill(skill);
      if (normalized !== '') {
        query = query.contains(
          'skills',
          JSON.stringify([{ normalized_name: normalized }])
        );
      }
    }
    if (typeof reviewStatus === 'string' && reviewStatus !== '') {
      query = query.eq('review_status', reviewStatus);
    }
    if (typeof processingState === 'string' && processingState !== '') {
      query = query.eq('processing_state', processingState);
    }

    const { data, error } = await query;
    if (error) {
      console.error('list applications failed:', error.message);
      res.status(500).json({ error: 'Failed to list applications' });
      return;
    }

    let rows = (data ?? []) as unknown as ApplicationRow[];

    // Free-text search across name / email / title / skills (PostgREST
    // cannot ilike a jsonb column inline). OR semantics, client-side on top
    // of the SQL filters above.
    if (typeof q === 'string' && q.trim() !== '') {
      const needle = q.trim().toLowerCase();
      rows = rows.filter((row) => {
        const text = [row.full_name, row.email, row.current_title]
          .filter((value): value is string => typeof value === 'string')
          .join(' ')
          .toLowerCase();
        const skills = JSON.stringify(row.skills ?? []).toLowerCase();
        return text.includes(needle) || skills.includes(needle);
      });
    }

    res.status(200).json(await withStaleness(rows));
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const { data, error } = await supabase
      .from('applications')
      .select(DETAIL_COLUMNS)
      .eq('id', id)
      .maybeSingle();

    if (error) {
      console.error('get application failed:', error.message);
      res.status(500).json({ error: 'Failed to fetch application' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const row = data as unknown as ApplicationRow;
    const [withFlags] = await withStaleness([row]);
    const job = await fetchJobSummary(row.job_id);

    res.status(200).json({ ...withFlags, job });
  })
);

/**
 * HR profile edits. The incoming `skills` array is treated as the NEW full
 * list of display strings: existing skill objects whose skill_name matches
 * an incoming string case-insensitively are preserved (keeping their AI
 * evidence), everything else is rebuilt as HR-sourced entries with no
 * evidence. AI output and staleness hashes are never recomputed here.
 */
const profileEditSchema = z
  .object({
    full_name: z.string(),
    email: z.string(),
    phone: z.string(),
    location: z.string(),
    current_title: z.string(),
    total_experience_years: z.number().min(0).max(99),
    links: z.array(
      z.object({
        label: z.string().max(120).nullable(),
        url: z.string().max(2000).nullable(),
      }),
    ),
    skills: z.array(z.string()),
  })
  .partial();

const statusEditSchema = z.object({
  review_status: z.enum(REVIEW_STATUSES),
});

function buildSkillObjects(
  incoming: string[],
  existing: SkillObject[]
): SkillObject[] {
  const displayNames: string[] = [];
  const seen = new Set<string>();
  for (const raw of incoming) {
    const display = raw.trim().replace(/\s+/g, ' ');
    if (display === '') continue;
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    displayNames.push(display);
  }

  const usedExisting = new Set<number>();
  const out: SkillObject[] = [];

  for (const display of displayNames) {
    const index = existing.findIndex(
      (e, i) =>
        !usedExisting.has(i) &&
        typeof e?.skill_name === 'string' &&
        e.skill_name.trim().toLowerCase() === display.toLowerCase()
    );
    if (index >= 0) {
      usedExisting.add(index);
      out.push(existing[index]);
    } else {
      out.push({
        skill_name: display,
        normalized_name: normalizeSkill(display),
        source: 'hr',
        evidence_quote: null,
        evidence_section: null,
        evidence_page: null,
      });
    }
  }

  return out;
}

const EDITABLE_FIELDS = [
  'full_name',
  'email',
  'phone',
  'location',
  'current_title',
  'total_experience_years',
  'links',
  'skills',
] as const;

router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const parsed = profileEditSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'Invalid profile update payload' });
      return;
    }

    const data = parsed.data;
    const update: Record<string, unknown> = {};
    for (const field of EDITABLE_FIELDS) {
      if (data[field] !== undefined) update[field] = data[field];
    }
    if (Object.keys(update).length === 0) {
      res.status(400).json({ error: 'No editable fields provided' });
      return;
    }

    const { data: current, error: fetchError } = await supabase
      .from('applications')
      .select('id, skills, hr_edited_fields')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) {
      console.error('application edit lookup failed:', fetchError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }
    if (!current) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    if (data.skills !== undefined) {
      update.skills = buildSkillObjects(
        data.skills,
        (current.skills ?? []) as SkillObject[]
      );
    }

    // Union of previously edited fields + the ones edited now (deduped).
    const editedFields = new Set<string>([
      ...((current.hr_edited_fields as string[] | null) ?? []),
      ...Object.keys(update),
    ]);
    update.hr_edited_fields = [...editedFields].sort();

    const { data: updated, error: updateError } = await supabase
      .from('applications')
      .update(update)
      .eq('id', id)
      .select(DETAIL_COLUMNS)
      .single();

    if (updateError || !updated) {
      console.error('application update failed:', updateError?.message);
      res.status(500).json({ error: 'Failed to update application' });
      return;
    }

    const row = updated as unknown as ApplicationRow;
    const job = await fetchJobSummary(row.job_id);
    const derived = stalenessFor(row, job);

    res.status(200).json({ ...row, ...derived, job });
  })
);

router.patch(
  '/:id/status',
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const parsed = statusEditSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: `Invalid review_status. Must be one of: ${REVIEW_STATUSES.join(', ')}`,
      });
      return;
    }

    const { data, error } = await supabase
      .from('applications')
      .update({ review_status: parsed.data.review_status })
      .eq('id', id)
      .select(DETAIL_COLUMNS)
      .single();

    if (error) {
      console.error('review status update failed:', error.message);
      res.status(500).json({ error: 'Failed to update review status' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }

    const row = data as unknown as ApplicationRow;
    const [withFlags] = await withStaleness([row]);
    const job = await fetchJobSummary(row.job_id);

    res.status(200).json({ ...withFlags, job });
  })
);
