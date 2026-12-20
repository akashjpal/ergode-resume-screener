# Implementation Plan — AI-Powered Resume Screening & Recruitment Platform

> Derived from `architecture.md` (revision 8). Each step is scoped to one file or one self-contained file-group, with its dependencies and done-when criteria. Phases are ordered so the system is testable as early as possible.

---

## Legend

- **Depends on:** files/steps that must exist before this one is built.
- **Verify:** the concrete check that confirms this file works.

---

## Phase P0 — Scaffold (15m)

### Step 0.1 — Repository layout

**Files:** directory tree only.

```
ergode-resume-screener/
├─ architecture.md
├─ docs/
│  └─ implementation-plan.md      ← this file
├─ README.md                      (placeholder in P0, filled in P7)
├─ .gitignore
├─ .env.example
├─ render.yaml
├─ Dockerfile
├─ docker-compose.yml
├─ frontend/
├─ backend/api/
├─ worker/worker/
├─ supabase/migrations/
├─ supabase/seed/
├─ sample-resumes/
└─ docs/
```

- Create empty dirs with `.gitkeep` where needed.
- `git init`, first commit, push to `https://github.com/akashjpal/ergode-resume-screener`.

**Verify:** `git ls-files` shows the tree; GitHub repo exists.

---

### Step 0.2 — `.gitignore`

**File:** `.gitignore`

- Ignore: `node_modules/`, `dist/`, `.env`, `__pycache__/`, `.venv/`, `.angular/`, `coverage/`, `*.pyc`, `.DS_Store`.
- Do **not** ignore: `.env.example`, `architecture.md`, `docs/`.

**Verify:** `git status` is clean after creating dirs.

---

### Step 0.3 — `.env.example`

**File:** `.env.example`

Content (names only, no values):

```
SUPABASE_URL=
SUPABASE_SECRET_KEY=
LLM_API_KEY=
LLM_MODEL=
LLM_BASE_URL=https://openrouter.ai/api/v1
HR_SEED_EMAIL=
HR_SEED_PASSWORD=
PORT=3000
```

**Verify:** names match architecture §8 exactly (no `SESSION_SECRET`, no anon key).

---

## Phase P1 — Supabase schema (30m)

### Step 1.1 — Migrations: tables

**File:** `supabase/migrations/001_tables.sql`

Create in order:

1. **`hr_users`** — `id uuid pk default gen_random_uuid()`, `email text unique not null`, `password_hash text not null`, `name text not null`, `created_at timestamptz default now()`.
2. **`sessions`** — `id uuid pk`, `user_id uuid → hr_users(id)`, `token_hash text unique not null`, `expires_at timestamptz not null`, `created_at timestamptz default now()`.
3. **`jobs`** — `id uuid pk`, `title text not null`, `department text`, `location text`, `description text`, `skills jsonb not null default '[]'`, `min_experience_years int`, `is_open boolean default true`, `created_by uuid → hr_users(id)`, `created_at`, `updated_at`.
4. **`applications`** — all profile columns + JSONB docs + `matches_inputs_hash`, `evaluation_inputs_hash`, `hr_edited_fields text[]`, `processing_state` with check constraint (`awaiting_analysis|queued|processing|processed|failed`), `review_status` with check constraint (`new|in_review|shortlisted|interview|rejected|hired`), `resume_sha256`, `analysis_model`, `analysis_prompt_version`, `extracted_at`, timestamps.
5. **`processing_jobs`** — `id uuid pk`, `application_id uuid → applications(id)`, `job_type text default 'analyze_resume'`, `state text check (queued|processing|done|failed)`, `attempts int default 0`, `max_attempts int default 3`, `run_after timestamptz`, `locked_at`, `locked_by text`, `last_error text`, timestamps.

**Also:**
- `CREATE INDEX applications_skills_gin ON applications USING GIN (skills jsonb_path_ops);`
- Partial unique index: `CREATE UNIQUE INDEX processing_jobs_active_unique ON processing_jobs (application_id) WHERE state IN ('queued','processing');`
- Enable RLS on every table with **no policies** for `anon`/`authenticated`.

**Depends on:** P0.
**Verify:** `supabase db push` succeeds; `\d+ applications` shows all columns and the GIN index.

---

### Step 1.2 — Migrations: RPCs

**File:** `supabase/migrations/002_rpcs.sql`

1. **`enqueue_ready_applications(p_job_id uuid)`** — `SECURITY DEFINER`. In a single statement: `UPDATE applications SET processing_state='queued', processing_error=NULL, updated_at=now() WHERE job_id=p_job_id AND processing_state='awaiting_analysis' RETURNING id`, then insert one `processing_jobs` row per returned id. Returns `integer` (count enqueued).
2. **`claim_processing_job(p_worker_id text)`** — `SECURITY DEFINER`. `SELECT … FROM processing_jobs WHERE state='queued' AND run_after<=now() ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED` → set `state='processing', locked_at=now(), locked_by=p_worker_id, attempts=attempts+1` → return the joined `applications` row.
3. **`enqueue_application(p_application_id uuid)`** — `SECURITY DEFINER`. For single-application re-run: move the application to `queued`, insert a `processing_jobs` row. Returns the count.

**Depends on:** Step 1.1.
**Verify:** call each RPC from SQL editor; `claim_processing_job` returns a row and locks it; a second concurrent call returns nothing.

---

### Step 1.3 — Storage bucket

**File:** `supabase/migrations/003_storage.sql`

- `INSERT INTO storage.buckets (id, name, public) VALUES ('resumes','resumes',false);`
- No storage policies (private; only `service_role` accesses it via the server-side SDK).

**Depends on:** P0 (Supabase project exists).
**Verify:** `supabase storage ls` shows the bucket; uploading via SDK works with the secret key.

---

### Step 1.4 — Seed script

**File:** `supabase/seed/seed.sql`

- Insert one HR user with `HR_SEED_EMAIL` and `HR_SEED_PASSWORD` (bcrypt-hashed at seed time by the build).
- Insert 1–2 demo jobs with `skills` JSONB arrays and `min_experience_years`.

**Depends on:** Steps 1.1–1.3.
**Verify:** `SELECT * FROM hr_users;` returns the seeded account.

---

## Phase P2 — Node.js API (60m)

### Step 2.1 — Project scaffold

**Files:**
- `backend/api/package.json` — deps: `express`, `@supabase/supabase-js`, `cookie-parser`, `express-rate-limit`, `bcryptjs` (or `argon2`), `zod` (validation).
- `backend/api/tsconfig.json`
- `backend/api/src/env.ts` — typed env reader (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `HR_SEED_EMAIL`, `HR_SEED_PASSWORD`, `PORT`); throws on missing required vars at startup.

**Depends on:** P0.
**Verify:** `npm install && npx tsc --noEmit` passes.

---

### Step 2.2 — Supabase client

**File:** `backend/api/src/supabase.ts`

- Creates a `SupabaseClient` with the **secret key** (server-side only). Exports it as a singleton.

**Depends on:** Step 2.1 (`env.ts`).
**Verify:** import works; a simple `from('hr_users').select('id').limit(1)` returns rows.

---

### Step 2.3 — Auth (login/logout/me)

**File:** `backend/api/src/auth.ts`

- `POST /api/auth/login` — email+password → look up `hr_users` → `bcrypt.compare` → generate 32-byte random token → `sha256(token)` → insert `sessions` row → `Set-Cookie: session=<token>; HttpOnly; Secure; SameSite=Lax; Path=/` → return `{ id, name, email }`.
- `POST /api/auth/logout` — delete the `sessions` row matching `sha256(cookie)`, clear the cookie.
- `GET /api/auth/me` — read the cookie, hash it, look up `sessions` with `expires_at > now()` → return the user or 401.
- Rate limiting: `express-rate-limit` on the login route (5/15min per IP).
- Generic error message on login failure ("Invalid credentials").

**Depends on:** Steps 2.1, 2.2, Step 1.4 (seeded user).
**Verify:** login with seeded credentials returns a session cookie; wrong password returns a generic 401; logout deletes the row (the old cookie returns 401 on the next `me` call).

---

### Step 2.4 — Auth middleware

**File:** `backend/api/src/middleware.ts`

- Express middleware: reads the `session` cookie → `sha256` → looks up `sessions` by `token_hash` with `expires_at > now()` → attaches the user to `req.user`; otherwise returns 401 JSON.
- Applied to every `/api/*` route except `/api/auth/login` and `/api/health`.

**Depends on:** Step 2.3.
**Verify:** unauthenticated `GET /api/jobs` returns 401; authenticated returns data.

---

### Step 2.5 — Jobs CRUD

**File:** `backend/api/src/jobs.ts`

- `GET /api/jobs` — list all (with per-state resume counts via a joined/lateral query or a second query).
- `POST /api/jobs` — zod-validated body: `title` (non-empty), `department?`, `location?`, `description?`, `min_experience_years?`, `skills[]` (trimmed, non-empty, deduped case-insensitively, capped at 30).
- `GET /api/jobs/:id` — detail + per-state resume counts.
- `PATCH /api/jobs/:id` — same validation; does **not** rewrite applications.
- `DELETE /api/jobs/:id` — soft-close (`is_open=false`) or hard-delete (arch decision; keep simple: soft-close).

**Depends on:** Step 2.4 (middleware).
**Verify:** create job with skills → persisted; duplicate case-insensitive skills deduped; >30 rejected; per-state counts return 0s.

---

### Step 2.6 — Upload endpoint

**File:** `backend/api/src/uploads.ts`

- `POST /api/jobs/:jobId/resumes` — multipart, **one PDF per request**.
- Validation pipeline: check `Content-Type` contains `application/pdf` → check first bytes are `%PDF-` → size limit (e.g. 10 MB).
- Generate UUID → `applications` row (`processing_state='awaiting_analysis'`, `review_status='new'`, `resume_sha256`, `resume_filename`, `resume_size_bytes`) → upload to Storage at `resumes/{application_id}.pdf` → on Storage failure, delete the row (rollback).
- Returns the created application (or a per-file validation error).

**Depends on:** Steps 2.2, 2.4, Step 1.3.
**Verify:** valid PDF uploads and creates a row; a `.txt` file or empty file is rejected with a reason; no `processing_jobs` row is created.

---

### Step 2.7 — Analyze endpoint

**File:** `backend/api/src/analyze.ts`

- `POST /api/jobs/:jobId/analyze` — calls `enqueue_ready_applications(job_id)` via Supabase RPC. Returns `{ enqueued: n }`. Idempotent by design (second click → `{enqueued: 0}`).
- `POST /api/applications/:id/reanalyze` — calls `enqueue_application(id)`. Only for `failed` or `processed` applications.
- `DELETE /api/applications/:id` — only while `awaiting_analysis`. Removes the Storage object + row.

**Depends on:** Steps 2.4, 2.6, Step 1.2 (RPCs).
**Verify:** first analyze returns N; immediate second returns 0; reanalyze on an `awaiting_analysis` row is rejected; delete removes the row and the Storage object.

---

### Step 2.8 — Applications list/detail/search/filter

**File:** `backend/api/src/applications.ts`

- `GET /api/applications` — query params: `job_id`, `skill`, `review_status`, `processing_state`, `q`.
  - `skill` → `applications.skills @> '[{"normalized_name":"<value>"}]'` (GIN-indexed JSONB containment).
  - `q` → case-insensitive `ILIKE` against `full_name`, `email`, `current_title`, and `skills::text`.
  - Each row includes `matches_stale` / `evaluation_stale` (computed by the staleness helper).
- `GET /api/applications/:id` — full detail: profile, `skills`, `experience`, `matches`, `evaluation`, `matches_stale`, `evaluation_stale`, `stale_reasons[]`, `hr_edited_fields`.
- `PATCH /api/applications/:id` — zod-validated: editable profile fields + `skills[]` (added/edited skills get `source: "hr"`); appends to `hr_edited_fields`; does **not** recompute AI output.
- `PATCH /api/applications/:id/status` — sets `review_status` only.

**Depends on:** Steps 2.2, 2.4.
**Verify:** filters return correct rows; `q=python` matches a candidate with "Python" in `skills::text`; staleness flags are correctly derived.

---

### Step 2.9 — Staleness helper

**File:** `backend/api/src/staleness.ts`

- `computeMatchesInputsHash(job_skills, resume_sha256, prompt_version, model)` → sha256 of the normalised set (trim → lowercase → collapse spaces → sort → unique).
- `computeEvaluationInputsHash(matchesInputs, skills_doc, experience_doc)` → sha256 of the combined JSON.
- `deriveStaleReasons(application, job)` → returns `{ matches_stale, evaluation_stale, stale_reasons[] }` by comparing recomputed hashes with the stored values.

**Depends on:** Step 2.1 (`env.ts` for model/prompt version from env).
**Verify:** unit test: identical inputs → identical hash; one changed skill → different hash.

---

### Step 2.10 — Resume streaming

**File:** `backend/api/src/resume.ts`

- `GET /api/applications/:id/resume` — authenticated; streams the PDF from the private bucket via a Supabase Storage signed URL (short-lived) or direct read; returns `Content-Type: application/pdf`.

**Depends on:** Steps 2.2, 2.4.
**Verify:** authenticated request returns the PDF; unauthenticated returns 401.

---

### Step 2.11 — Health + static file serving

**File:** `backend/api/src/server.ts`

- `GET /api/health` — pings Supabase (`select 1` via RPC or `.from().select().limit(1)`); returns `{ status: 'ok' }`.
- Serves `frontend/dist/<app>/browser` as static files with a catch-all to `index.html` (Angular routing).
- Binds to `[IP_ADDRESS]` on `process.env.PORT` (default 3000).
- Mounts all routes under `/api/*`.

**Depends on:** Steps 2.3–2.10.
**Verify:** `npm run dev` → `/api/health` returns ok; `GET /` returns the Angular page (once P4 is built; in P2 a placeholder `index.html` suffices).

---

## Phase P3 — Python worker (60m)

### Step 3.1 — Project scaffold

**Files:**
- `worker/requirements.txt` — `supabase`, `pymupdf`, `openai` (or `httpx`), `pydantic`, `python-dotenv`.
- `worker/worker/__init__.py`
- `worker/worker/env.py` — reads `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`; throws on missing.
- `worker/worker/db.py` — Supabase client (secret key); helpers for `claim_processing_job`, marking done/failed, updating the application row.

**Depends on:** P0.
**Verify:** `pip install -r requirements.txt` succeeds; `from worker import env; env.LLM_API_KEY` reads from `.env`.

---

### Step 3.2 — Claim loop

**File:** `worker/worker/main.py`

- Infinite loop: generate a `worker_id` (uuid4) → call `claim_processing_job(worker_id)` → if a job is returned: process it → mark `done` or `failed` → loop. If no job: sleep 3s → loop.
- Signal handling for clean shutdown.

**Depends on:** Step 3.1 (`db.py`).
**Verify:** start the worker with a queued job in the DB → it claims, logs, and processes (even if the LLM call stubbed).

---

### Step 3.3 — PDF text extraction

**File:** `worker/worker/extraction.py`

- `extract_per_page(pdf_bytes) -> list[str]` — PyMuPDF, one string per page.
- `total_text(pages) -> str` — join with `\n\n`.
- Threshold check: if total text < ~50 chars → raise `ScannedPdfError` (image-only PDF).

**Depends on:** Step 3.1.
**Verify:** run against a synthetic PDF → correct per-page text; run against an image-only PDF → raises `ScannedPdfError`.

---

### Step 3.4 — LLM client

**File:** `worker/worker/llm.py`

- OpenAI-compatible `chat/completions` to OpenRouter (`base_url`, `api_key`, `model` from env).
- `call_llm(messages, response_schema) -> dict`:
  - Try `response_format: {type: 'json_schema', json_schema: …}` with low temperature.
  - If the provider rejects `response_format` → re-issue with prompt-embedded JSON instructions (fallback).
  - Parse the response with a Pydantic model; on mismatch → bounded repair retry (re-send with the validation error appended).
  - Timeout + bounded exponential-backoff retries on transient failures.
- `PYDANTIC_MODELS`: `ExtractionResponse`, `MatchingResponse`, `EvaluationResponse` — matching the JSONB document shapes in architecture §6.

**Depends on:** Step 3.1 (`env.py`).
**Verify:** with a real key and model: a simple extraction prompt returns valid JSON that parses into the Pydantic model; an invalid model id returns a clear error.

---

### Step 3.5 — Prompts

**File:** `worker/worker/prompts.py`

Three prompt templates (string constants, versioned):

1. **`EXTRACTION_PROMPT`** — "Given the resume text, extract: full_name, email, phone, location, links, current_title, total_experience_years, skills (each with skill_name, normalized_name, evidence_quote, evidence_section, evidence_page), experience roles. Say unknown rather than guess. Evidence must be verbatim."
2. **`MATCHING_PROMPT`** — "Given the job's required skills and the resume text, return one verdict per required skill: matched (clear synonyms and related technologies count), partial (some but not all evidenced), missing (no evidence). Each matched/partial verdict requires a verbatim quote. Snapshot the required skill name. Explain briefly."
3. **`EVALUATION_PROMPT`** — "Given the verified extraction and match table, write a readable summary grounded strictly in the facts. Must not recommend hire/reject. Must explicitly compare total_experience_years against the job's min_experience_years. Cite verbatim evidence."

Each prompt includes the `PROMPT_VERSION` string (bumped when the wording changes).

**Depends on:** None (pure text).
**Verify:** prompts are importable strings; `PROMPT_VERSION` is set.

---

### Step 3.6 — Evidence grounding

**File:** `worker/worker/evidence.py`

- `verify_quote(quote, full_text, pages) -> {verified: bool, page: int | None, section: str | None}`
  - Normalise whitespace/case → confirm the quote occurs in the concatenated text.
  - Derive the page: the page where the quote **starts** (the first page whose normalised text contains the quote's opening words).
  - If not found in any single page but found in the concatenation → attributed to the page it begins on.
  - If not found at all → `verified=False`.
- `ground_matches(matches, pages)` — for each item: if `status in ('matched','partial')` and the quote doesn't verify → downgrade to `missing` with `explanation: "Evidence could not be verified."`

**Depends on:** Step 3.3 (per-page texts).
**Verify:** unit test with a known quote → correct page; a fabricated quote → downgraded to missing.

---

### Step 3.7 — Analysis pipeline (orchestrator)

**File:** `worker/worker/pipeline.py`

- `analyze_resume(application, job, pages, full_text) -> dict`:
  1. Call LLM 1 (extraction) → Pydantic-validated `ExtractionResponse`.
  2. Call LLM 2 (matching) with job's `skills` + full text → `MatchingResponse`.
  3. Run `ground_matches` (Step 3.6) to verify/downgrade.
  4. Call LLM 3 (evaluation) with the verified extraction + match table → `EvaluationResponse`; also quote-verify its citations.
  5. Compute `matches_inputs_hash` and `evaluation_inputs_hash` (same normalisation as Node's `staleness.ts`).
  6. Return the complete update payload: profile columns, `skills` JSONB, `experience` JSONB, `matches` JSONB, `evaluation` JSONB, `analysis_model`, `analysis_prompt_version`, `matches_inputs_hash`, `evaluation_inputs_hash`, `extracted_at`.

**Depends on:** Steps 3.3, 3.4, 3.5, 3.6.
**Verify:** with a real key: one synthetic resume → the payload has all fields populated; `matches.items[]` has verified quotes; `evaluation.summary` is readable and grounded.

---

### Step 3.8 — Persist + error handling

**File:** `worker/worker/persist.py`

- `persist_results(application_id, payload)` — one atomic single-row `UPDATE` to `applications` (all JSONB docs + profile + hashes + `processing_state='processed'`), and mark the `processing_jobs` row `done`.
- `persist_failure(application_id, error)` — record `last_error`; if `attempts < max_attempts` → schedule a retry (`run_after = now() + backoff`); else → `processing_state='failed'`, mark the queue row `failed`.
- During a Re-run, previous results stay in the row until the new results replace them in this final update.

**Depends on:** Steps 3.1 (`db.py`), 3.7.
**Verify:** a successful pipeline run results in `processing_state='processed'` and all JSONB docs populated; a simulated failure increments `attempts` and schedules a retry.

---

## Phase P4 — Angular SPA (70m)

### Step 4.1 — Project scaffold

**Files:**
- `frontend/` — Angular CLI scaffold (`ng new frontend --standalone --routing --style=scss`).
- `frontend/src/app/app.routes.ts` — routes: `/login`, `/jobs`, `/jobs/:id`, `/applications`, `/applications/:id`; auth guard on all but `/login`.
- `frontend/src/app/interceptors/auth.interceptor.ts` — redirects to `/login` on 401.
- `frontend/src/app/services/api.service.ts` — typed HTTP client wrapper (same-origin `/api/*`).

**Depends on:** P0.
**Verify:** `ng build` succeeds; the auth guard blocks unauthenticated access.

---

### Step 4.2 — Login screen

**File:** `frontend/src/app/pages/login/login.component.ts` (+ `.html`, `.scss`)

- Email + password form → `POST /api/auth/login` → on success, navigate to `/jobs`.
- Generic error message display.

**Depends on:** Step 4.1.
**Verify:** login with seeded credentials lands on `/jobs`; wrong password shows the error; refresh keeps the session (cookie).

---

### Step 4.3 — Jobs dashboard

**File:** `frontend/src/app/pages/jobs/jobs-dashboard.component.ts` (+ `.html`, `.scss`)

- Landing page after login. Job cards with per-state resume counts (`awaiting analysis`, `queued`, `processing`, `processed`, `failed`) and quick actions.
- "Create job" button → modal or route to the job form (title, department, location, description, min experience, required skills list with add/remove chips).
- Open/close toggle on each card.

**Depends on:** Steps 4.1, 2.5 (API).
**Verify:** create a job → it appears on the dashboard with 0s; edit works; close works.

---

### Step 4.4 — Job workspace (upload + analyze + progress)

**File:** `frontend/src/app/pages/jobs/job-workspace.component.ts` (+ `.html`, `.scss`)

- **Upload zone**: multi-select file picker + drag-and-drop, PDFs only; uploads one request per file with 2–3 concurrent; per-file list shows `Uploading…` / `Ready for analysis` / rejection reason; cap 20 per pick.
- **Awaiting analysis table**: rows in `awaiting_analysis` with filename, size, uploaded time, Remove (pre-analysis only).
- **Analyze button**: label "Analyze N resumes"; disabled at 0; enabled at ≥ 1; busy state while enqueue is in flight; on success, the button empties and the progress table takes over.
- **Progress table**: counts per `processing_state`; per-application rows; failed rows show the error + Retry; polls every 2–3 s while any is `queued`/`processing`; stops when idle.

**Depends on:** Steps 4.1, 2.6, 2.7.
**Verify:** batch upload shows per-file progress; Analyze button states correct; progress updates live; retry works.

---

### Step 4.5 — Candidates list

**File:** `frontend/src/app/pages/applications/applications-list.component.ts` (+ `.html`, `.scss`)

- Table across all jobs: name, email, current title, job title, `review_status` badge, `processing_state`.
- Search box (`q`) + filter dropdowns: job, skill (datalist of all known skills), processing state, review status.
- No AI-score ranking column.

**Depends on:** Steps 4.1, 2.8.
**Verify:** filters return correct rows; text search matches by name and skill.

---

### Step 4.6 — Application detail

**File:** `frontend/src/app/pages/applications/application-detail.component.ts` (+ `.html`, `.scss`)

Sections (top to bottom):

1. **Candidate profile** — name, email, phone, location, links, current title, total experience vs. the job's `min_experience_years`, resume download link.
2. **Stale-results banners** — "Results may be stale — Re-run AI analysis" above the match panel when `matches_stale` and/or above the summary when `evaluation_stale`.
3. **Skill-match panel** — three columns (Matched / Partial / Missing) with header counts; each matched/partial row: skill name, verbatim quote, "Section · p.N"; skills marked `source: "hr"` get an "Added by HR" tag; missing rows: "No evidence found in the resume". No percentage/score.
4. **Evaluation summary** — readable text with citations (quote, section, page). Experience comparison called out.
5. **HR edit form** — extracted fields + skills array (add/remove); skills get `source: "hr"`; profile fields flagged as "edited by HR" when in `hr_edited_fields`.
6. **Review status selector** — HR-only dropdown (new / in_review / shortlisted / interview / rejected / hired).
7. **Re-run AI analysis** — button with overwrite confirmation dialog.

**Depends on:** Steps 4.1, 2.8, 2.10.
**Verify:** all sections render with real processed data; stale banners appear after an edit; re-run shows a confirmation and updates results; status change persists.

---

### Step 4.7 — Shared components (small)

**File:** `frontend/src/app/shared/` — any small reusable pieces extracted while building 4.3–4.6:
- `status-badge.component.ts` — colour-coded `review_status` / `processing_state` badge.
- `skill-chip.component.ts` — a skill chip (used in job form and match panel).
- `stale-banner.component.ts` — the scoped "Results may be stale" banner.

**Depends on:** Step 4.1.
**Verify:** used consistently in 4.3–4.6.

---

## Phase P5 — Docker + E2E (30m)

### Step 5.1 — Dockerfile

**File:** `Dockerfile`

Multi-stage:

1. **`frontend-build`** — Node image; `cd frontend && npm ci && npm run build`.
2. **`api-build`** — Node image; `cd backend/api && npm ci && npx tsc`.
3. **`runtime`** — Python slim + Node runtime copied in; Python venv with `worker/requirements.txt`; copy `backend/api/dist`, `frontend/dist/<app>`, `worker/`; non-root user.
- Default `CMD`: start the Node API (serves Angular + `/api`).
- Worker: same image, command override `python -m worker.main`.

**Depends on:** P2, P3, P4.
**Verify:** `docker build .` succeeds.

---

### Step 5.2 — docker-compose.yml

**File:** `docker-compose.yml`

- `api`: build from the Dockerfile; ports `3000:3000`; `env_file: .env`; command = default (Node API).
- `worker`: build from the same Dockerfile; `env_file: .env`; command = `python -m worker.main`.
- Scale the worker: `docker compose up --scale worker=2`.

**Depends on:** Step 5.1.
**Verify:** `docker compose up` serves the full app; upload → analyze → results works end-to-end.

---

### Step 5.3 — Synthetic sample data

**Files:** `sample-resumes/` (3–5 synthetic PDFs with varied profiles/skills) + `supabase/seed/seed.sql` (already created in P1, may add demo jobs).

**Depends on:** Step 1.4.
**Verify:** upload them via the UI → results are realistic.

---

### Step 5.4 — Test journeys J1–J9

Run the test plan (architecture §12) against the local Docker stack.

- J1 Auth → J9 Privacy (all except J10 deploy).

**Depends on:** Step 5.2, 5.3.
**Verify:** all journeys pass; screenshots captured to `docs/`.

---

## Phase P6 — Deploy to Render (30m)

### Step 6.1 — render.yaml

**File:** `render.yaml`

```yaml
services:
  - type: web
    name: api
    runtime: docker
    dockerfilePath: ./Dockerfile
    healthCheckPath: /api/health
    plan: free
    envVars:
      - key: SUPABASE_URL
        sync: false
      - key: SUPABASE_SECRET_KEY
        sync: false
      - key: LLM_API_KEY
        sync: false
      - key: LLM_MODEL
        sync: false
      - key: LLM_BASE_URL
        value: https://openrouter.ai/api/v1
      - key: HR_SEED_EMAIL
        sync: false
      - key: HR_SEED_PASSWORD
        sync: false
      - key: PORT
        value: "3000"

  - type: worker
    name: worker
    runtime: docker
    dockerfilePath: ./Dockerfile
    dockerCommand: python -m worker.main
    plan: starter
    envVars:
      - key: SUPABASE_URL
        sync: false
      - key: SUPABASE_SECRET_KEY
        sync: false
      - key: LLM_API_KEY
        sync: false
      - key: LLM_MODEL
        sync: false
      - key: LLM_BASE_URL
        value: https://openrouter.ai/api/v1
```

**Depends on:** Step 5.1.
**Verify:** the YAML is valid; deploying creates both services.

---

### Step 6.2 — Deploy + smoke test (J10)

- Push to `main` → Render auto-deploys → enter secrets in the dashboard → run J10.
- Document the cold-start note (~1 min after 15 min idle) in the README.

**Depends on:** Step 6.1, owner provides keys.
**Verify:** J10 passes on the live URL.

---

## Phase P7 — Docs & submission (25m)

### Step 7.1 — README.md

**File:** `README.md`

- Prerequisites (Node 18+, Python 3.11+, Docker, Supabase project, OpenRouter key).
- Setup: clone → `.env` → `supabase db push` → seed → `docker compose up`.
- Env var reference (names only).
- Architecture overview → link to `architecture.md`.
- Known limitations (mirror §10).
- AI tools used.
- Demo HR credentials.
- LAN testing caveat (Secure cookie over plain HTTP).
- Render cold-start note.

**Depends on:** All previous phases.
**Verify:** a stranger can run the project from the README alone.

---

### Step 7.2 — Screenshots / recording

**File:** `docs/` — screenshots of each main workflow (login, job create, batch upload, results with evidence, edit + stale banner, search/filter).

**Depends on:** Step 5.4.
**Verify:** all journeys visible in screenshots.

---

### Step 7.3 — Final push

- Ensure `architecture.md`, `README.md`, `docs/`, `render.yaml`, `Dockerfile`, `docker-compose.yml`, all source code are committed and pushed to `main`.

**Verify:** submission checklist (architecture §14) is complete.

---

## Dependency graph

```
P0 ──→ P1 (schema) ──→ P2 (API)  ──→ P4 (Angular)  ──→ P5 (Docker+E2E) ──→ P6 (Deploy) ──→ P7 (Docs)
 │                        │              │
 └──→ P3 (worker) ────────┘──────────────┘
```

- P2 and P3 can proceed in parallel once P1 is done.
- P4 can be built against the endpoint contract (§4.2) while P3 is still being tested.
- P5 requires all of P2/P3/P4. P6 requires P5. P7 requires P6.

## Open items (owner supplies before the marked phase)

| Item | Needed before |
|---|---|
| Supabase project URL + secret key | P2 smoke |
| OpenRouter API key + chosen model (must support JSON-schema structured output) | P3 testing |
| Render account + GitHub repo access | P6 |
| Synthetic resume PDFs | P5 |
