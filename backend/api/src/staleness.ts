import { createHash } from 'crypto';
import type { ApplicationRow, JobRow, Staleness } from './types';

/**
 * ============================================================================
 * CRITICAL SHARED CONTRACT with the Python worker (worker/).
 * ============================================================================
 *
 * The worker recomputes these exact hashes before running analysis and skips
 * applications whose stored hash matches. The Node API recomputes them to
 * derive the matches_stale / evaluation_stale flags shown to HR.
 *
 * BOTH SIDES MUST PRODUCE BYTE-IDENTICAL CANONICAL STRINGS. The rules are:
 *
 * 1. The canonical string is JSON with:
 *      - OBJECT KEYS SORTED RECURSIVELY (default lexicographic order; Python:
 *        json.dumps(obj, sort_keys=True)). This makes the hash independent of
 *        Postgres JSONB key reordering. Arrays keep their order.
 *        (All keys in the hashed docs are ASCII, so JS UTF-16 sort and
 *        Python code-point sort agree.)
 *      - separators (',', ':') i.e. NO spaces (Python:
 *        json.dumps(obj, sort_keys=True, separators=(',', ':'),
 *                   ensure_ascii=False)),
 *      - ensure_ascii=False (JS emits raw UTF-8 for non-ASCII; Python's
 *        default ensure_ascii=True would escape and break the hash),
 *      - UTF-8 encoded before hashing. Hashed docs contain only strings,
 *        ints, bools and nulls (no floats, whose formatting differs between
 *        JS and Python).
 * 2. Hash = lowercase hex sha256 of the UTF-8 canonical string
 *    (Python: hashlib.sha256(canonical.encode('utf-8')).hexdigest()).
 * 3. Skill normalization: trim, collapse internal whitespace runs to a single
 *    space, lowercase. Then: drop empties, dedupe (first occurrence wins),
 *    sort ascending with the JS default lexicographic sort (Array.prototype.sort
 *    with no comparator = UTF-16 code-unit order). For ASCII skill names this
 *    matches Python's sorted(); for non-ASCII, the worker must replicate JS
 *    code-unit ordering.
 * 4. Matches hash inputs:
 *      - job skills: the job's skills array AFTER normalizeSkillSet
 *      - resume_sha256: the application's stored hex digest
 *      - prompt_version / model: the values that WILL be used for the run
 * 5. Evaluation hash inputs: the stored (or freshly recomputed) matches
 *    inputs hash, plus the skills and experience documents verbatim (JSON
 *    documents as stored in Postgres; null when missing).
 * ============================================================================
 */

/** Normalize one skill display string: trim, collapse spaces, lowercase. */
export function normalizeSkill(skill: string): string {
  return skill.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Normalize a list of skill strings into the canonical form used in the
 * matches inputs hash: normalize each, drop empties, dedupe (first spelling
 * wins), sort ascending (JS default lexicographic sort).
 */
export function normalizeSkillSet(skills: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const skill of skills) {
    const normalized = normalizeSkill(skill);
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.sort();
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * JSON.stringify with object keys sorted recursively (arrays keep order,
 * undefined object properties are omitted like JSON.stringify). Matches the
 * worker's json.dumps(obj, sort_keys=True, separators=(',', ':'),
 * ensure_ascii=False).
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalStringify(item === undefined ? null : item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return (
    '{' +
    keys
      .map((key) => JSON.stringify(key) + ':' + canonicalStringify(obj[key]))
      .join(',') +
    '}'
  );
}

/**
 * Hash of everything that determines the MATCHES output.
 * Canonical (recursively sorted keys, see header comment).
 */
export function computeMatchesInputsHash(
  jobSkills: string[],
  resumeSha256: string,
  promptVersion: string,
  model: string
): string {
  const canonical = canonicalStringify({
    skills: normalizeSkillSet(jobSkills),
    resume_sha256: resumeSha256,
    prompt_version: promptVersion,
    model: model,
  });
  return sha256Hex(canonical);
}

/**
 * Hash of everything that determines the EVALUATION output.
 * Canonical (recursively sorted keys, see header comment).
 *
 * skillsDoc / experienceDoc are the JSON documents as stored in the
 * applications row (arrays of skill objects / experience entries), or null.
 */
export function computeEvaluationInputsHash(
  matchesInputsHash: string,
  skillsDoc: unknown,
  experienceDoc: unknown
): string {
  const canonical = canonicalStringify({
    matches_inputs_hash: matchesInputsHash,
    skills: skillsDoc ?? null,
    experience: experienceDoc ?? null,
  });
  return sha256Hex(canonical);
}

interface MinimalApplication {
  resume_sha256: string;
  skills: unknown;
  experience: unknown;
  matches: {
    prompt_version?: string;
    model?: string;
    items?: { normalized_name?: string }[];
  } | null;
  evaluation: unknown;
  matches_inputs_hash: string | null;
  evaluation_inputs_hash: string | null;
  analysis_prompt_version: string | null;
  analysis_model: string | null;
}

/**
 * Derive staleness flags for an application against its parent job.
 *
 * The model/prompt_version used for recomputation is the one recorded ON the
 * stored matches document when present, falling back to the application-level
 * analysis_model / analysis_prompt_version columns (which is what the worker
 * wrote there when analysis ran).
 *
 * Rules:
 *  - matches_stale is false when `matches` is null ("not analyzed yet" is not
 *    staleness) or when no stored matches_inputs_hash exists to compare with.
 *  - evaluation_stale is false when `evaluation` is null or when no stored
 *    evaluation_inputs_hash exists.
 *  - stale_reasons: 'job requirements changed' is added when the normalized
 *    job skills differ from the normalized skills recorded in the stored
 *    matches items. 'resume replaced' is intentionally not detectable (a
 *    replaced resume resets the row) and is never emitted.
 */
export function deriveStaleReasons(
  application: MinimalApplication,
  job: Pick<JobRow, 'skills'> | null | undefined
): Staleness {
  const jobSkills = job?.skills ?? [];
  const normalizedJobSkills = normalizeSkillSet(jobSkills);

  const matchesDoc = application.matches ?? null;
  const model = matchesDoc?.model ?? application.analysis_model ?? '';
  const promptVersion =
    matchesDoc?.prompt_version ?? application.analysis_prompt_version ?? '';

  const recomputedMatchesHash = computeMatchesInputsHash(
    jobSkills,
    application.resume_sha256,
    promptVersion,
    model
  );

  // --- matches staleness ---
  let matchesStale = false;
  let jobRequirementsChanged = false;
  if (matchesDoc !== null && application.matches_inputs_hash) {
    matchesStale = recomputedMatchesHash !== application.matches_inputs_hash;
  }

  // Detect "job requirements changed" by comparing the job's current
  // normalized skills with what the stored matches items cover.
  if (matchesDoc !== null && Array.isArray(matchesDoc.items)) {
    const storedSkillNames = matchesDoc.items
      .map((item) => (item && typeof item.normalized_name === 'string' ? item.normalized_name : ''))
      .filter((n) => n !== '');
    const storedSet = [...new Set(storedSkillNames)].sort();
    const jobSet = [...new Set(normalizedJobSkills)].sort();
    if (
      storedSet.length !== jobSet.length ||
      storedSet.some((s, i) => s !== jobSet[i])
    ) {
      jobRequirementsChanged = true;
    }
  }

  // --- evaluation staleness ---
  let evaluationStale = false;
  if (
    application.evaluation !== null &&
    application.evaluation !== undefined &&
    application.evaluation_inputs_hash
  ) {
    const baseMatchesHash =
      application.matches_inputs_hash ?? recomputedMatchesHash;
    const recomputedEvaluationHash = computeEvaluationInputsHash(
      baseMatchesHash,
      application.skills ?? null,
      application.experience ?? null
    );
    evaluationStale = recomputedEvaluationHash !== application.evaluation_inputs_hash;
  }

  const staleReasons: string[] = [];
  if (jobRequirementsChanged) staleReasons.push('job requirements changed');
  if (matchesStale && !jobRequirementsChanged) {
    staleReasons.push('analysis inputs changed');
  }
  if (evaluationStale) {
    staleReasons.push('extracted skills or experience changed since analysis');
  }

  return {
    matches_stale: matchesStale,
    evaluation_stale: evaluationStale,
    stale_reasons: staleReasons,
  };
}

/** Convenience wrapper typed for full application rows. */
export function stalenessFor(
  application: ApplicationRow,
  job: Pick<JobRow, 'skills'> | null | undefined
): Staleness {
  return deriveStaleReasons(application, job);
}
