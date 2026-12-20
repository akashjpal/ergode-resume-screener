-- ============================================================
-- seed.sql — Phase P1, Step 1.4
-- Seeds one HR account + 2 demo jobs. Idempotent: safe to re-run.
--
-- Plain PostgreSQL — run it in the Supabase SQL editor OR psql.
-- The bcrypt hash is computed in-database with pgcrypto (bcrypt,
-- $2a$ format — compatible with bcryptjs in the API) at insert time.
--
-- BEFORE RUNNING: edit the two values inside the DO block below
-- (v_email / v_password) to your chosen HR login. They correspond
-- to HR_SEED_EMAIL / HR_SEED_PASSWORD in .env — keep them in sync.
-- Never commit real credentials.
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
DECLARE
  -- >>> EDIT THESE TWO LINES <<<
  v_email    text := '[EMAIL]';
  v_password text := '[PASSWORD]';

  v_user_id uuid;
BEGIN
  -- 1. HR account (upsert so re-seeding keeps the same user id
  --    and refreshes the password hash)
  INSERT INTO hr_users (email, password_hash, name)
  VALUES (v_email, crypt(v_password, gen_salt('bf', 10)), 'Demo HR')
  ON CONFLICT (email) DO UPDATE
    SET password_hash = EXCLUDED.password_hash
  RETURNING id INTO v_user_id;

  -- 2. Demo jobs (skills = JSONB array of display strings).
  --    WHERE NOT EXISTS keeps re-runs from duplicating the demo jobs.
  INSERT INTO jobs (title, department, location, description, skills, min_experience_years, created_by)
  SELECT
    'Senior Backend Engineer',
    'Engineering',
    'Remote',
    'Build and operate scalable services in Python. Strong Postgres and Docker experience required.',
    '["Python", "PostgreSQL", "Docker", "REST APIs"]'::jsonb,
    5,
    v_user_id
  WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE title = 'Senior Backend Engineer');

  INSERT INTO jobs (title, department, location, description, skills, min_experience_years, created_by)
  SELECT
    'Frontend Engineer',
    'Engineering',
    'Bengaluru, India',
    'Ship polished user-facing features with Angular and TypeScript.',
    '["Angular", "TypeScript", "CSS"]'::jsonb,
    2,
    v_user_id
  WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE title = 'Frontend Engineer');
END
$$;
