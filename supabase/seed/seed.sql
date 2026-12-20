-- ============================================================
-- seed.sql — Phase P1, Step 1.4
-- Seeds one HR account + 1–2 demo jobs.
--
-- NOT idempotent by default: re-running inserts a second HR user on
-- conflict of email? No — email is UNIQUE, so the ON CONFLICT below
-- makes the HR user upsert-safe. Demo jobs are always inserted; run
-- once per fresh database.
--
-- Usage (psql — the Supabase SQL editor does NOT support \set / :vars;
-- use the psql command line):
--
--   psql "$SUPABASE_DB_URL" \
--     -v hr_seed_email="$HR_SEED_EMAIL" \
--     -v hr_seed_password_hash="$(node -e "console.log(require('bcryptjs').hashSync(process.argv[1],10))" "$HR_SEED_PASSWORD")" \
--     -f supabase/seed/seed.sql
--
-- The bcrypt hash is computed at seed time (never commit the password
-- or its hash).
-- ============================================================

\set ON_ERROR_STOP on

-- 1. HR account (upsert so re-seeding keeps the same user id)
INSERT INTO hr_users (email, password_hash, name)
VALUES (
  :'hr_seed_email',
  :'hr_seed_password_hash',
  'Demo HR'
)
ON CONFLICT (email) DO UPDATE
  SET password_hash = EXCLUDED.password_hash;

-- 2. Demo jobs (skills = JSONB array of display strings)
INSERT INTO jobs (title, department, location, description, skills, min_experience_years, created_by)
VALUES
  (
    'Senior Backend Engineer',
    'Engineering',
    'Remote',
    'Build and operate scalable services in Python. Strong Postgres and Docker experience required.',
    '["Python", "PostgreSQL", "Docker", "REST APIs"]'::jsonb,
    5,
    (SELECT id FROM hr_users WHERE email = :'hr_seed_email')
  ),
  (
    'Frontend Engineer',
    'Engineering',
    'Bengaluru, India',
    'Ship polished user-facing features with Angular and TypeScript.',
    '["Angular", "TypeScript", "CSS"]'::jsonb,
    2,
    (SELECT id FROM hr_users WHERE email = :'hr_seed_email')
  );
