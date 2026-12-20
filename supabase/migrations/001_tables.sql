-- ============================================================
-- 001_tables.sql — Phase P1, Step 1.1
-- Creates the 5 core tables, indexes, and RLS (deny-by-default).
-- Run order: 001_tables.sql → 002_rpcs.sql → 003_storage.sql
-- ============================================================

-- ------------------------------------------------------------
-- 1. hr_users — seeded HR accounts (no public signup)
-- ------------------------------------------------------------
CREATE TABLE hr_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------
-- 2. sessions — server-side, revocable HR sessions.
--    Only the SHA-256 hash of the opaque token is stored.
-- ------------------------------------------------------------
CREATE TABLE sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES hr_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

-- ------------------------------------------------------------
-- 3. jobs — job openings + required skills.
--    skills is a JSONB array of display strings:
--    ["Python", "PostgreSQL", "Docker"]
--    (trimmed, non-empty, deduped case-insensitively, capped at 30 —
--     enforced in the API layer, not by this constraint)
-- ------------------------------------------------------------
CREATE TABLE jobs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title                text NOT NULL,
  department           text,
  location             text,
  description          text,
  skills               jsonb NOT NULL DEFAULT '[]'::jsonb,
  min_experience_years integer,
  is_open              boolean NOT NULL DEFAULT true,
  created_by           uuid REFERENCES hr_users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------
-- 4. applications — one candidate's application for one job.
--    Profile columns + AI output documents as JSONB.
--    skills / experience / matches / evaluation are NULL until
--    the worker's atomic final update populates them.
-- ------------------------------------------------------------
CREATE TABLE applications (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id                  uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,

  -- Resume file (private Storage bucket: resumes/{id}.pdf)
  resume_path             text NOT NULL,
  resume_filename         text NOT NULL,
  resume_size_bytes       bigint NOT NULL,
  resume_sha256           text NOT NULL,
  resume_text             text,

  -- Processing lifecycle (worker-owned)
  processing_state        text NOT NULL DEFAULT 'awaiting_analysis'
                          CHECK (processing_state IN
                            ('awaiting_analysis', 'queued', 'processing',
                             'processed', 'failed')),
  processing_error        text,

  -- HR-owned review pipeline (never touched by AI)
  review_status           text NOT NULL DEFAULT 'new'
                          CHECK (review_status IN
                            ('new', 'in_review', 'shortlisted',
                             'interview', 'rejected', 'hired')),

  -- Extracted candidate profile (worker LLM call 1; editable by HR)
  full_name               text,
  email                   text,
  phone                   text,
  location                text,
  links                   jsonb,
  current_title           text,
  total_experience_years  numeric(4, 1),

  -- AI output documents (NULL before analysis)
  skills                  jsonb,
  experience              jsonb,
  matches                 jsonb,
  evaluation              jsonb,

  -- HR edit tracking
  hr_edited_fields        text[] NOT NULL DEFAULT '{}',

  -- Staleness hashes (recomputed at read time; stored values compared)
  matches_inputs_hash     text,
  evaluation_inputs_hash  text,

  -- Provenance of the last analysis
  analysis_model          text,
  analysis_prompt_version text,
  extracted_at            timestamptz,

  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- GIN index for the skill filter: skills @> '[{"normalized_name": "..."}]'
CREATE INDEX applications_skills_gin
  ON applications USING GIN (skills jsonb_path_ops);

CREATE INDEX applications_job_id_idx ON applications (job_id);
CREATE INDEX applications_processing_state_idx ON applications (processing_state);

-- ------------------------------------------------------------
-- 5. processing_jobs — durable work queue (rows created only at
--    Analyze / Retry / Re-run time, never at upload).
-- ------------------------------------------------------------
CREATE TABLE processing_jobs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  job_type       text NOT NULL DEFAULT 'analyze_resume',
  state          text NOT NULL DEFAULT 'queued'
                 CHECK (state IN ('queued', 'processing', 'done', 'failed')),
  attempts       integer NOT NULL DEFAULT 0,
  max_attempts   integer NOT NULL DEFAULT 3,
  run_after      timestamptz NOT NULL DEFAULT now(),
  locked_at      timestamptz,
  locked_by      text,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- One active (queued/processing) job per application — hard backstop
-- against double enqueue from double-clicks or racing API requests.
CREATE UNIQUE INDEX processing_jobs_active_unique
  ON processing_jobs (application_id)
  WHERE state IN ('queued', 'processing');

CREATE INDEX processing_jobs_claim_idx
  ON processing_jobs (state, run_after, created_at, id);

-- ------------------------------------------------------------
-- RLS — enable on every table with NO policies for
-- anon/authenticated. All access goes through the Node API / Python
-- worker using the service_role secret key (bypasses RLS).
-- ------------------------------------------------------------
ALTER TABLE hr_users        ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions        ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs            ENABLE ROW LEVEL SECURITY;
ALTER TABLE applications    ENABLE ROW LEVEL SECURITY;
ALTER TABLE processing_jobs ENABLE ROW LEVEL SECURITY;
