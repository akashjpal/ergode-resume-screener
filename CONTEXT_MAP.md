# Context Map — Ergode Resume Screener

> One-page map of the project: what each piece is, what technology and version it uses, how the pieces connect, and how to run the whole thing.
> Deeper references: `architecture.md` (design, rev 8) and `docs/implementation-plan.md` (build plan, phases P0–P7).

---

## 1. What this project is

An AI-powered resume screening and recruitment platform for HR teams.

1. HR users log in and create job openings with a list of **required skills**.
2. They upload candidate resumes (**PDF only**).
3. They press **Analyze** — a background worker runs a 3-step LLM pipeline per resume: extract profile, match required skills with verbatim evidence (exact name matches resolved in code first), write an evidence-cited evaluation summary.
4. HR reviews the Matched / Missing skill table, reads the summary, edits extracted data, sets a review status (new → shortlisted → interview → …), and can re-run the AI when inputs change (unchanged re-runs are skipped instantly by the worker's hash guard).

Everything is one repo, one Postgres (Supabase), one Docker image (API + worker), and one frontend bundle served by the API.

---

## 2. Tech stack and exact versions

### Frontend (`frontend/`)

| Package | Declared | Installed |
|---|---|---|
| Angular (`@angular/core`, `common`, `compiler`, `platform-browser`, `forms`, `router`) | `^20.3.0` | `20.3.36` |
| `@angular/build` (application builder) | `^20.3.0` | `20.3.43` |
| `@angular/cli` | `^20.3.0` | 20.3.x |
| TypeScript | `~5.8.0` | 5.8.x |
| RxJS | `~7.8.0` | 7.8.x |
| zone.js | `~0.15.0` | 0.15.x |

- Angular 20, **standalone components** (no NgModules), strict mode, SCSS.
- Angular Material is used **only for pagination**: the shared `app-paginator` component (`frontend/src/app/shared/paginator.component.ts`) wraps `<mat-paginator>` (azure-blue prebuilt theme) and is used by the job workspace Progress table and the Candidates list — client-side, 10 rows per page.
- No SSR. Lazy-loaded route components.

### Backend API (`backend/api/`)

| Package | Declared | Installed |
|---|---|---|
| Node.js (Docker base image) | `node:20-slim` | 20.x |
| Express | `^4.21.2` | `4.22.3` |
| TypeScript | `^5.6.0` | `5.9.3` |
| `@supabase/supabase-js` | `^2.45.0` | `2.120.1` |
| `zod` (request validation) | `^3.25.0` | `3.25.76` |
| `bcryptjs` (password hashing) | `^3.0.2` | `3.0.3` |
| `express-rate-limit` | `^7.5.0` | `7.5.1` |
| `multer` (multipart uploads, memory storage) | `^2.0.1` | `2.5.0` |
| `cookie-parser` | `^1.4.7` | `1.4.7` |
| `dotenv` | `^16.4.5` | `16.6.1` |
| `tsx` (dev runner) | `^4.19.0` | 4.19.x |

### Worker (`worker/`)

| Package | Version (in image venv) | Role |
|---|---|---|
| Python | 3.11+ (image: Debian `python3`; local venv: 3.13.5) | runtime |
| `supabase` (supabase-py) | 2.34.3 | DB RPCs + Storage download |
| `pymupdf` (`fitz`) | 2.3 | PDF text extraction per page |
| `google-adk` | 2.17.1 | graph `Workflow` + `Agent`/`LlmAgent` orchestration of all 3 LLM steps |
| `litellm` | 1.114.2 | model gateway used by ADK's `LiteLlm` wrapper → OpenRouter |
| `pydantic` | 2.14.4 | agent `output_schema` + response validation |
| `python-dotenv` | 1.2.4 | `.env` loading |

### Infrastructure / external services

| Service | What it is | Used for |
|---|---|---|
| **Supabase Postgres** | Managed PostgreSQL | all 5 tables, queue, RPCs |
| **Supabase Storage** | Object storage | private `resumes` bucket (PDFs) |
| **OpenRouter** | LLM gateway (OpenAI-compatible `chat/completions`) | 3 LLM calls per analysis; model configured via `LLM_MODEL` |
| **Docker** | Multi-stage build, one image for API + worker | local stack, E2E, Render |
| **Render** | Hosting target (P6, `render.yaml` + deploy not yet added) | web service (API) + worker service |

Supabase Auth is **not** used — sessions are custom: opaque token in an `HttpOnly` cookie, its SHA-256 stored in `sessions`.

---

## 3. Repository map — what each thing is

```
ergode-resume-screener/
├─ CONTEXT_MAP.md                 ← this file
├─ architecture.md                design doc (data model, flows, security)
├─ docs/implementation-plan.md    phased build plan P0–P7 + test journeys
├─ .env.example                   env var names (no values)
├─ Dockerfile                     multi-stage: frontend build → API build → runtime
├─ docker-compose.yml             services: api (port 3000) + worker
├─ .dockerignore                  excludes node_modules/dist/.env from build context
│
├─ supabase/
│  ├─ migrations/001_tables.sql   the 5 tables + indexes + RLS on
│  ├─ migrations/002_rpcs.sql     3 SECURITY DEFINER functions (the work queue)
│  ├─ migrations/003_storage.sql  private "resumes" bucket
│  └─ seed/seed.sql               1 HR user (bcrypt at seed time) + 2 demo jobs
│
├─ backend/api/                   Express + TypeScript API
│  ├─ src/env.ts                  env reader; throws if required vars missing
│  ├─ src/supabase.ts             Supabase client singleton (secret key)
│  ├─ src/auth.ts                 /api/auth/login|logout|me
│  ├─ src/middleware.ts           requireAuth (cookie → sha256 → sessions lookup)
│  ├─ src/jobs.ts                 jobs CRUD + per-state resume counts
│  ├─ src/uploads.ts              PDF upload: MIME + %PDF- magic + 10 MB, row→Storage, rollback
│  ├─ src/analyze.ts              analyze / reanalyze / delete-awaiting (calls RPCs)
│  ├─ src/staleness.ts            hash contract (shared with worker)
│  ├─ src/applications.ts         list/search/filter, detail, HR edit, status
│  ├─ src/resume.ts               authenticated PDF streaming
│  ├─ src/server.ts               wiring, /api/health, static SPA serving
│  └─ src/types.ts                row/document TS interfaces
│
├─ worker/                        Python background worker
│  ├─ requirements.txt
│  └─ worker/
│     ├─ env.py, db.py            env loading, Supabase/RPC/Storage helpers
│     ├─ main.py                  claim loop: claim → process → persist, sleep 3 s
│     ├─ extraction.py            PyMuPDF per-page text; ScannedPdfError (<50 chars)
│     ├─ adk_workflow.py          Google ADK graph Workflow: 3 LLM agents + function nodes (grounding, finalize)
│     ├─ schemas.py               Pydantic models used as ADK output_schema
│     ├─ hashing.py               canonical hash contract (sort_keys JSON) + sha256 hashes
│     ├─ llm.py                   LLMError exception only (kept for main.py failure handling)
│     ├─ prompts.py               3 versioned prompts + reference JSON schemas (PROMPT_VERSION)
│     ├─ evidence.py              verbatim quote verification + page derivation
│     ├─ pipeline.py              analyze_resume(): PDF extract → seed ADK workflow state → run graph
│     └─ persist.py               atomic result UPDATE, retry/backoff, failure state
│
├─ frontend/                      Angular 20 SPA
│  ├─ src/app/app.routes.ts       /login, /jobs, /jobs/:id, /applications, /applications/:id
│  ├─ src/app/guards/auth.guard.ts        blocks routes without valid session
│  ├─ src/app/interceptors/auth.interceptor.ts  withCredentials + 401 → /login
│  ├─ src/app/services/api.service.ts     typed HTTP wrapper for every endpoint
│  ├─ src/app/services/auth.service.ts    cached /me, login/logout
│  ├─ src/app/pages/login/                login screen
│  ├─ src/app/pages/jobs/jobs-dashboard   job cards, create modal, close
│  ├─ src/app/pages/jobs/job-workspace    upload pool, awaiting table, Analyze, polling progress
│  ├─ src/app/pages/applications/applications-list   search + filters
│  ├─ src/app/pages/applications/application-detail match panel, evaluation, HR edit, re-run
│  ├─ src/app/shared/             status-badge, skill-chip, stale-banner
│  └─ src/styles.scss             design tokens (CSS variables)
│
├─ scripts/generate_sample_resumes.py   4 synthetic PDFs (run inside the image venv)
├─ scripts/backfill_hashes.py   one-off v1→v2 canonical staleness-hash migration (no LLM calls)
└─ sample-resumes/                4 synthetic resume PDFs (fictional people)
```

---

## 4. How the components connect

### Runtime topology

```
                    ┌─────────────────────────────────────────────┐
 Browser (HR user)  │  Express API  :3000  (backend/api)          │
 ── HTTP ──────────▶│  serves /api/*  AND  the Angular SPA bundle │
   cookie `session` │  uses SUPABASE_SECRET_KEY (service role)    │
                    └───────────────┬─────────────────────────────┘
                                    │ supabase-js
                                    ▼
                    ┌─────────────────────────────────────────────┐
                    │  Supabase Postgres                          │
                    │   hr_users, sessions, jobs, applications,   │
                    │   processing_jobs  +  RPCs  +  RLS (deny)   │
                    │  Supabase Storage — private bucket resumes  │
                    └───────────────┬─────────────────────────────┘
                                    │ claim_processing_job RPC
                                    │ UPDATE applications
                    ┌───────────────▼─────────────────────────────┐
                    │  Python worker  (worker/worker/main.py)     │
                    │  loops: claim → download PDF → extract →    │
                    │  ADK graph workflow → persist               │
                    └───────────────┬─────────────────────────────┘
                                    │ ADK LiteLlm → HTTPS
                                    ▼
                              OpenRouter (LLM_MODEL)
```

There is **no direct connection between the API and the worker**. The database is their only interface: the API creates rows and enqueues via RPCs; the worker claims via RPC and writes results back.

### Key flows

**Login**
`LoginComponent` → `POST /api/auth/login` → API checks `hr_users.password_hash` with bcrypt → creates 32-byte token, stores `sha256(token)` in `sessions` (expires 7 d) → `Set-Cookie: session=...; HttpOnly; Secure; SameSite=Lax` → response `{id, name, email}`. Every later request: cookie → `requireAuth` → `sha256` → `sessions JOIN hr_users` lookup. Logout deletes the row (token dead immediately).

**Upload (cheap, reversible, no queue row yet)**
`JobWorkspaceComponent` uploads one PDF per request (`POST /api/jobs/:jobId/resumes`, multipart field `file`, max 20 per pick, 2 concurrent) → API checks job open, MIME, `%PDF-` magic bytes, ≤10 MB → inserts `applications` row (`awaiting_analysis`, `new`) with sha256 → uploads to Storage at `resumes/{application_id}.pdf` → on storage failure deletes the row.

**Analyze (the queue)**
`JobWorkspaceComponent` "Analyze N resumes" → `POST /api/jobs/:jobId/analyze` → RPC `enqueue_ready_applications(job_id)` — one atomic statement moves all `awaiting_analysis` rows of that job to `queued` and inserts one `processing_jobs` row each; returns count (idempotent: second click → 0). Partial unique index `processing_jobs_active_unique` makes double-enqueue impossible.

**Worker processing**
`main.py` calls RPC `claim_processing_job(worker_id)` — `FOR UPDATE SKIP LOCKED` picks the oldest due `queued` job, marks it and its application `processing`, increments `attempts`, returns the `applications` row. **Skip-guard first:** `pipeline.analysis_unchanged()` recomputes `matches_inputs_hash` (job skills + resume sha256 + model + prompt version) and `evaluation_inputs_hash` (+ persisted skills/experience, so HR edits force a re-run); when both equal the stored ones the analysis is kept as-is — `persist_results(app_id, {}, …)` marks processed and the queue row `done` in ~1s with zero LLM calls. Otherwise the worker downloads the PDF from Storage and runs `analyze_resume()` (`pipeline.py`) which extracts text and executes the **Google ADK graph `Workflow`** (`adk_workflow.py`, `Workflow(name="resume_analysis")`, model = ADK `LiteLlm("openrouter/<LLM_MODEL>")`):
`START → extraction_agent → matching_prep_node → matching_agent → ground_matches_node → evaluation_prep_node → evaluation_agent → ground_evaluation_node → finalize_node`.
1. `extraction_agent` (LLM, `output_schema=ExtractionResponse`) → profile + skills with verbatim quotes + experience; `matching_prep_node` sets each skill's `normalized_name` **in code** (`hashing.normalize_skill` — never from the AI), then computes exact code matches (`compute_code_matches`: identical `normalized_name` + verified quote) and sends only the remaining skill pairs to the AI
2. `matching_agent` (LLM, `output_schema=MatchingResponse`) → one verdict per remaining required skill: `matched` / `missing` + quote; `ground_matches_node` runs `evidence.ground_matches` — unverifiable quotes are downgraded to `missing` — then merges code + AI results in required-skill order (`merge_match_items`)
3. `evaluation_agent` (LLM, `output_schema=EvaluationResponse`) → grounded summary + citations; its prompt receives only **stable** fields (items/model/prompt_version — never `generated_at`, for run-to-run consistency); `ground_evaluation_node` runs `evidence.ground_evaluation`, dropping unverifiable citations; summary explicitly compares `total_experience_years` to `min_experience_years`; forbidden from recommending hire/reject
→ `finalize_node` computes `matches_inputs_hash` and `evaluation_inputs_hash` and returns the payload → `persist_results()` does one atomic `UPDATE applications` with all docs/profile/hashes + `processing_state='processed'`, then marks the queue row `done`. Failures → `persist_failure()`: retry with backoff while `attempts < max_attempts`, else `failed` with a readable `processing_error`. ADK workflow/LLM/validation errors are mapped to `LLMError`. Each LLM agent node has `RetryConfig` (3 attempts, 2 s then 8 s).

**Freshness (staleness)**
`analysis_model`, `analysis_prompt_version`, `resume_sha256`, `job.skills` feed the matches hash; the persisted docs feed the evaluation hash. On every read the API recomputes and compares against the stored hashes (`staleness.ts: deriveStaleReasons`) and returns `matches_stale`, `evaluation_stale`, `stale_reasons[]` (always non-empty when a flag is true: `job requirements changed`, `analysis inputs changed`, `extracted skills or experience changed since analysis`). **HR skill/experience edits make the evaluation stale; matches stay valid.** Re-running overwrites AI docs but keeps HR edits and review status. UI: amber **Stale** pill beside the affected section heading + stale banner above that section.

**Hash contract (cross-language)**
`backend/api/src/staleness.ts` and `worker/worker/hashing.py` must produce byte-identical SHA-256 hashes:
- normalize skills: `trim → collapse whitespace → lowercase → dedupe → sort`
- `matches_inputs_hash = sha256(canonicalJSON({skills, resume_sha256, prompt_version, model}))`
- `evaluation_inputs_hash = sha256(canonicalJSON({matches_inputs_hash, skills, experience}))`
- canonical JSON = compact (`separators=(',', ':')`), raw UTF-8, **object keys sorted recursively** (`json.dumps(..., sort_keys=True)` / recursive `canonicalStringify`), so Postgres JSONB key reordering does not change the hash. Hashed docs contain no floats.
- One-off migration for pre-v2 rows: `worker/.venv/Scripts/python.exe scripts/backfill_hashes.py` (preserves genuine staleness for HR-edited/changed-input rows).

### Database objects

| Table | Represents | Notes |
|---|---|---|
| `hr_users` | HR accounts (seeded; no signup) | `email` unique, `password_hash` bcrypt |
| `sessions` | revocable HR sessions | stores only `token_hash` (sha256), `expires_at` |
| `jobs` | job openings + `skills` JSONB array of display strings | `is_open` soft-close, `min_experience_years` |
| `applications` | one candidate's application for one job: profile columns + `skills`/`experience`/`matches`/`evaluation` JSONB + hashes + `processing_state` + `review_status` | NULL docs before analysis; `hr_edited_fields text[]` |
| `processing_jobs` | durable work queue | `state` queued/processing/done/failed, `attempts`, `max_attempts`, `run_after` |

RPCs (`002_rpcs.sql`, all `SECURITY DEFINER`): `enqueue_ready_applications(p_job_id)` (batch), `claim_processing_job(p_worker_id)` (LOCK-SKIP claiming), `enqueue_application(p_application_id, p_allowed_states)` (single retry/re-run, defaults to failed+processed).

States:

- `processing_state`: `awaiting_analysis → queued → processing → processed | failed`; `failed → queued` (Retry); `processed → queued` (Re-run)
- `review_status` (HR only): `new`, `in_review`, `shortlisted`, `interview`, `rejected`, `hired`
- RLS is enabled on **all** tables with **no policies** — every non-service role is denied; API and worker use the secret key.

### API endpoints (all JSON `{ "error": "..." }` on failure)

| Method + path | Auth | Purpose |
|---|---|---|
| `GET /api/health` | public | Supabase ping → `{status:'ok'}` |
| `POST /api/auth/login` | public (rate-limited 5/15min/IP) | email+password → session cookie |
| `POST /api/auth/logout` | public | delete session, clear cookie |
| `GET /api/auth/me` | cookie | current HR user or 401 |
| `GET /api/jobs` | ✓ | list + per-state `resume_counts` |
| `POST /api/jobs` | ✓ | create (zod: every field required — title/department/location/description non-empty, integer experience ≥ 0, ≥ 1 skill; skills trimmed/deduped case-insensitively/cap 30) |
| `GET/PATCH/DELETE /api/jobs/:id` | ✓ | detail+counts / update / soft-close (`is_open=false`) |
| `POST /api/jobs/:jobId/resumes` | ✓ | upload one PDF (multipart field `file`, ≤10 MB) |
| `POST /api/jobs/:jobId/analyze` | ✓ | RPC batch enqueue → `{enqueued:n}` |
| `POST /api/applications/:id/reanalyze` | ✓ | RPC single enqueue (failed/processed only, else 409) |
| `DELETE /api/applications/:id` | ✓ | only while `awaiting_analysis`; removes Storage object + row |
| `GET /api/applications` | ✓ | filters: `job_id`, `skill` (normalized_name, JSONB `@>` via JSON string filter), `processing_state`, `review_status`, `q` (case-insensitive substring OR across name/email/title/skills, client-side); adds staleness flags |
| `GET /api/applications/:id` | ✓ | full detail + staleness + embedded `job` |
| `PATCH /api/applications/:id` | ✓ | HR profile/skills edit (skills as display strings, source `hr`), appends `hr_edited_fields`; never recomputes AI |
| `PATCH /api/applications/:id/status` | ✓ | `review_status` only |
| `GET /api/applications/:id/resume` | ✓ | streams PDF bytes (`application/pdf`) |

### Frontend routes

| Route | Component | What the user does |
|---|---|---|
| `/login` | `LoginComponent` | email + password sign-in |
| `/jobs` | `JobsDashboardComponent` | see per-state counts, create job, close job |
| `/jobs/:id` | `JobWorkspaceComponent` | upload PDFs (drag-drop, pool of 2), remove awaiting, Analyze button, live progress table (2.5 s poll, paginated 10/page), Retry failed |
| `/applications` | `ApplicationsListComponent` | search + job/skill/state/status filters across all jobs (paginated 10/page, silent 2.5 s poll so processing states update live) |
| `/applications/:id` | `ApplicationDetailComponent` | profile (links as bulleted list), stale pill + banner on affected sections, Matched/Missing columns with verbatim quotes, evaluation + citations, HR edit form, review status, re-run with confirm |

---

## 5. How to run the project

### Prerequisites

- Docker (with compose) — engine 29.x verified here
- Node.js 20+ (for local dev; 26 verified)
- Python 3.11+ (only for local worker dev)
- A **Supabase** project (URL + secret service-role key)
- An **OpenRouter** API key + a model that supports JSON-schema structured output

### 1. Environment file

Copy `.env.example` to `.env` and fill it:

```env
SUPABASE_URL=https://<project>.supabase.co
SUPABASE_SECRET_KEY=<service-role secret key>
LLM_API_KEY=<openrouter key>
LLM_MODEL=<e.g. google/gemini-2.5-flash or openai/gpt-4.1-mini>
LLM_BASE_URL=https://openrouter.ai/api/v1
HR_SEED_EMAIL=hr@example.com
HR_SEED_PASSWORD=<choose a password>
PORT=3000
```

### 2. Create the schema (Supabase)

Run the migrations in order (`supabase db push` with the Supabase CLI, or paste each into the SQL editor):

```
supabase/migrations/001_tables.sql    # tables, indexes, RLS on
supabase/migrations/002_rpcs.sql      # queue functions
supabase/migrations/003_storage.sql   # private resumes bucket
```

Then seed one HR user + 2 demo jobs. `supabase/seed/seed.sql` is plain SQL that runs in the **Supabase SQL editor** or psql — no psql variables needed. Edit the two values inside the `DO` block (`v_email`, `v_password` — same as `HR_SEED_EMAIL` / `HR_SEED_PASSWORD` in `.env`) and run it. The bcrypt hash is computed in-database with `pgcrypto`'s `crypt()` (`$2a$` format, verified by bcryptjs in the API). Safe to re-run.

### 3. Run the stack with Docker (recommended)

```bash
docker compose up --build          # api on http://localhost:3000 + 1 worker
# or scale workers:
docker compose up --build --scale worker=2
```

- API: `http://localhost:3000` (also serves the Angular SPA at `/`)
- Health check: `GET http://localhost:3000/api/health`
- Worker pod runs `python -m worker.main` inside the same image.

Log in at `http://localhost:3000` with `HR_SEED_EMAIL` / `HR_SEED_PASSWORD`, open a job, upload PDFs from `sample-resumes/`, click **Analyze**.

### 4. Local development (without Docker)

```bash
# API
cd backend/api && npm install && npm run dev        # tsx watch, port 3000

# Worker (needs Python 3.11+; use the project venv — not the bare `pip` command)
cd worker
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt   # PowerShell
# source .venv/bin/activate && pip install -r requirements.txt  # bash
.\.venv\Scripts\python.exe -m worker.main                        # loops every 3 s

# Frontend
cd frontend && npm install
npm run build                                        # outputs frontend/dist/frontend/browser — served by the API
# or for dev with live reload (API must be running on :3000):
npm start                                            # ng serve on :4200 — /api is proxied to :3000 (proxy.conf.json)
```

Note: the frontend build output must exist at `frontend/dist/frontend/browser` (or set `FRONTEND_DIST_PATH`) for the API to serve the SPA. A production build is required before the API's static serving works.

### 5. Generate sample resumes (already included)

```bash
docker run --rm \
  -v "<repo>/sample-resumes:/out" -v "<repo>/scripts:/scripts" \
  -e OUT_DIR=/out ergode-resume-screener \
  python /scripts/generate_sample_resumes.py
```

4 synthetic PDFs are committed in `sample-resumes/` — fictional people, safe to upload.

---

## 6. Known caveats and deferred items

- **Secure cookie over plain HTTP**: the session cookie is `Secure`, so browsers will not send it over `http://localhost` in some setups — local login may need a `NODE_ENV`-conditional flag or HTTPS. Test via `localhost` or HTTPS.
- **Migrations/seed**: schema, RPCs, seed and live analysis have been exercised against the Supabase project; a `docker compose up` E2E run and the formal J1–J9 journey checklist are still pending.
- **Worker Python version**: `google-adk` requires Python ≥3.11 (local venv 3.13.5, image Debian `python3` 3.11). On Windows set `PYTHONUTF8=1`. LLM calls go through ADK `LiteLlm` (`openrouter/<LLM_MODEL>`) and take ~1–2 min each with `z-ai/glm-5.3-flash`.
- **P6 (Render deploy)** and **P7 (README, screenshots, final push)** are still to come.
- **Push to GitHub** is deferred by the user; no `git remote` is configured yet.
- `.env` is gitignored and excluded from the Docker build context; never commit secrets.
- One cosmetic Angular compiler warning (`NG8102`) remains in the jobs dashboard template — no effect on the build.

---

## 7. Build/test commands cheat sheet

| Where | Command | Does |
|---|---|---|
| repo root | `docker build -t ergode-resume-screener .` | build the single multi-stage image |
| repo root | `docker compose up --build` | run API + worker |
| `backend/api` | `npm run dev` / `npm run build` / `npm run typecheck` | dev server / tsc build / typecheck |
| `frontend` | `npm run build` | production Angular build → `dist/frontend/browser` |
| `worker` | `python -m py_compile worker/*.py` | syntax check |
| `worker` | `python -m worker.main` | start the claim loop (`PYTHONUTF8=1` recommended on Windows) |
| repo root | `worker/.venv/Scripts/python.exe scripts/backfill_hashes.py` | migrate v1→v2 staleness hashes (idempotent; no LLM calls) |
| repo root | `worker/.venv/Scripts/python.exe scripts/test_logic.py` | offline pipeline-logic tests, ~1 s, no LLM/network |
| repo root | `worker/.venv/Scripts/python.exe scripts/test_pipeline.py --check <id-prefix>` | fast free pipeline sanity check against a real application row (read-only) |
| repo root | `worker/.venv/Scripts/python.exe scripts/test_pipeline.py --run <id-prefix>` | full live pipeline run, read-only (nothing persisted; costs LLM tokens) |
| repo root | `worker/.venv/Scripts/python.exe scripts/test_pipeline.py --pdf f.pdf --skills "Python, Go"` | full live pipeline on a local PDF, no DB row needed |
| any | `git log --oneline` | commits: P1–P4 (`f8e4a6c`), P5 (`0803099`) |
