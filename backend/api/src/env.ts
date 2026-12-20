import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

// Load .env from the first of these that exists:
//   1. <CWD>/.env              (the directory the API was started from)
//   2. backend/api/.env        (__dirname is src/ or dist/)
//   3. <repo root>/.env
// Starting the API from backend/api would otherwise miss the repo-root .env.
const dotenvCandidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(__dirname, '../.env'),
  path.resolve(__dirname, '../../../.env'),
];
for (const candidate of dotenvCandidates) {
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: candidate });
    break;
  }
}

const REQUIRED_VARS = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY'] as const;

const missing = REQUIRED_VARS.filter(
  (name) => !process.env[name] || process.env[name]!.trim() === ''
);

if (missing.length > 0) {
  // Fail fast, listing ALL missing vars at once.
  throw new Error(
    `Missing required environment variables: ${missing.join(', ')}. ` +
      'Copy .env.example to .env and fill in the values.'
  );
}

export const SUPABASE_URL: string = process.env.SUPABASE_URL as string;
export const SUPABASE_SECRET_KEY: string = process.env.SUPABASE_SECRET_KEY as string;

export const LLM_API_KEY: string = process.env.LLM_API_KEY ?? '';
export const LLM_MODEL: string = process.env.LLM_MODEL ?? '';
export const LLM_BASE_URL: string = process.env.LLM_BASE_URL ?? '';

export const HR_SEED_EMAIL: string = process.env.HR_SEED_EMAIL ?? '';
export const HR_SEED_PASSWORD: string = process.env.HR_SEED_PASSWORD ?? '';

/** Server port (PORT env var, default 3000). */
export const PORT: number = (() => {
  const parsed = Number(process.env.PORT);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3000;
})();

/**
 * Version tag written into AI output documents (matches / evaluation) and
 * mixed into the staleness input hashes. Bump whenever the worker's prompts
 * change in a way that should invalidate stored analyses.
 */
export const PROMPT_VERSION = 'v1';

/**
 * Default model recorded for analysis. The Python worker must use the exact
 * same string when computing matches_inputs_hash (see staleness.ts).
 */
export const ANALYSIS_MODEL_DEFAULT = LLM_MODEL;
