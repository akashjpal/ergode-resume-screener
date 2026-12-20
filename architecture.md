# Architecture — AI-Powered Resume Screening & Recruitment Platform

> High-level architecture for the Ergode Vibe Coder Challenge 6 submission.
> Status: **locked design**, pre-implementation. Scope: **core requirements only** (8 functional requirements + 5 acceptance-checklist items).
> Revision 7 (**final**): confirmed data model — **one `applications` table** carrying `skills`, `experience`, `matches`, `evaluation` as JSONB columns (no `application_skills`/`skill_matches`/`evaluations` child tables; matches + evaluation are **persisted, not generated on the fly**); job required skills in `jobs.skills` JSONB (`job_skills` table removed); server-side revocable `sessions` table; Render hosting (free API web service + paid worker).

## 1. Context and constraints

- **Goal:** an HR-facing recruitment app that lets HR users create job openings, upload PDF resumes (individually or in batches), review AI-extracted candidate details, see matched/missing skills with resume evidence, and read an evidence-cited evaluation summary.
- **Human oversight is mandatory:** the system is decision support only. It never auto-rejects, auto-shortlists, or ranks candidates as a hiring decision. Analysis is **never** started implicitly by an upload — HR explicitly clicks **Analyze**.
- **Data:** sample / synthetic resumes and HR accounts only.
- **Time budget:** ~6 hours to build, deploy, test, and document.
- **Stakeholder familiarity:** Angular, Node.js, Python (FastAPI), .NET Core. The chosen stack stays inside that set so the code is easy to explain and modify.
- **Core scope includes the acceptance checklist**, notably field review/correction and evidence-backed skill matching.
- **Deferred (bonus) features:** simple or configurable match percentage / weights, HR override of individual match verdicts, duplicate-resume detection, role-specific interview-question generation, OCR for scanned resumes.

## 2. Decisions at a glance

| Area | Decision | Why |
|---|---|---|
| Frontend | Angular (standalone SPA), built in the Docker image and served by the Node API on the same origin | No CORS, one public endpoint, stack the owner knows |
| Public API | Node.js + TypeScript, owns auth, jobs CRUD, uploads, file serving, HR edits, status updates | Public surface stays in one place with the auth boundary |
| Upload UX | **Batch upload, scoped to a job**: multi-select / drag-and-drop many PDFs from the job page; each file is uploaded, validated and stored separately | One-by-one upload is tedious for real applicant volumes; per-file requests isolate failures and give per-file progress |
| Analysis trigger | **Explicit "Analyze" button** on the job page. Enabled when the job has ≥ 1 resume `awaiting_analysis` (state from server). The server only enqueues `awaiting_analysis` resumes; already queued/processing/processed are untouched | HR stays in control of when LLM calls (cost, latency) are spent; accidental uploads never trigger AI; double-clicks are harmless |
| Concurrency | Worker pool claim via `FOR UPDATE SKIP LOCKED`; scale by raising the Render worker service's `numInstances` (1 worker = sequential, 2+ = parallel) | Parallelism is an infrastructure dial, not a code change |
| AI / document processing | Python worker (`python -m worker.main`), no public ingress | Python has the strongest PDF and LLM tooling; worker is isolated from HTTP traffic |
| Queue | Postgres `processing_jobs` table, **rows are created at Analyze / Retry / Re-run time**, not at upload | Upload is cheap and reversible; only HR-approved work gets queued; jobs survive restarts; built-in retries |
| Database + file storage | Supabase: Postgres for all data and a **private** Storage bucket (`resumes`) for PDFs | One vendor, one server-side secret; official SDKs for Node and Python |
| Data shape | **5 tables only**: `hr_users`, `sessions`, `jobs`, `applications`, `processing_jobs`. Nested/document data lives in JSONB columns: `jobs.skills` (required skills array) and, on `applications`: `skills`, `experience`, `matches`, `evaluation` (plus `resume_text`). **GIN index on `applications.skills`** for the skill filter | No child tables for per-skill rows; job requirements and candidate skills share one shape; the worker saves all results in one atomic single-row update; filterable inside the same Postgres — no second document database |
| Skill matching | **AI matching with quote grounding**: LLM call 2 returns a verdict per required skill (`matched` / `partial` / `missing`) with a verbatim quote; Python verifies the quote exists in the extracted resume text and derives the page number; the verified result is persisted in `applications.matches` | Handles synonyms and context that alias lists miss, while the quote check prevents hallucinated matches |
| Match display | **Matched / Partial / Missing columns + counts** (e.g. "4 matched · 1 partial · 2 missing of 7 required"); **no percentage/score in core** | Satisfies "show matched and missing skills" + evidence requirement; avoids a single score being read as an automated ranking |
| Freshness | **Persist results; never recompute on page view.** Each analysis stores two scoped hashes: `matches_inputs_hash` (job's `skills` set + `resume_sha256` + prompt version/model) and `evaluation_inputs_hash` (the same + the extracted `skills`/`experience` documents). Staleness is derived at read time — the match panel goes stale when job skills or model/prompt change; the summary additionally when HR edits extracted skills/experience. HR clicks **Re-run** (full 3-call pipeline) to refresh | Stable, deterministic results and an audit trail; no LLM cost/latency on every page view; HR stays in control of when results are regenerated; HR skill edits don't falsely invalidate matches |
| LLM | OpenRouter (OpenAI-compatible Chat Completions) with structured JSON output via the worker; **3 focused calls per analysis** (extract profile/skills → match required skills → evaluation summary) | Model is env-configurable; key stays server-side; focused prompts are easier to evaluate and validate |
| Packaging | One multi-stage `Dockerfile`; API and worker share the image and differ by start command | Fits Render Blueprint's per-service `dockerfilePath` + `dockerCommand` |
| Hosting | **Render** (Blueprint `render.yaml`): `api` **web service** on the free plan + `worker` **background worker** on the paid Starter plan (~$7/mo) | Owner already has Render; same one-image/two-commands shape; worker must be paid because Render offers no free Background Workers |
| Auth | Email + password for seeded HR users; **server-side sessions table** (hashed opaque token, expiry, revocable on logout) + `HttpOnly` cookie | Real server-side logout/revocation for candidate PII; simple, self-contained, no second auth system to reason about |
| Repository | Public GitHub repo `ergode-resume-screener` under `akashjpal` | Submission requires a Git repo URL |

## 3. System context (high level)

```
                        ┌─────────────────────────────── Render (Blueprint) ────────────────────────────────┐
                        │                                                                                    │
  HR user's browser     │   api  (Node.js + TypeScript, web service, listens on $PORT)                       │
  ──────────────────▶   │   • serves built Angular SPA  (same origin → no CORS)                              │
  Angular SPA           │   • /api/auth/*   login, logout, me                                                 │
  (cookie session)      │   • /api/jobs/*   job openings, required skills, batch upload, ANALYZE enqueue     │
                        │   • /api/applications/*   list/search/filter, detail, edit, status, resume download│
                        │                                                                                    │
                        └───────────────┬───────────────────────────────────────────────┬────────────────────┘
                                        │ Supabase SDK (secret key, server-side)        │
                                        ▼                                               ▼
                        ┌───────────────────────────────┐              ┌──────────────────────────────────┐
                        │  Supabase Postgres            │◀─ claim/upd ─│  worker pool (Python, no ingress) │
                        │  hr_users, sessions, jobs     │              │  • N instances (numInstances)     │
                        │  (skills JSONB), applications │── results ──▶│  • claim one job at a time        │
                        │  (skills / experience /       │              │  • download PDF from Storage      │
                        │  matches / evaluation as      │              │  • extract text (PyMuPDF)         │
                        │  JSONB documents),            │              │  • LLM 1: extract profile+skills  │
                        │  processing_jobs              │              │  • LLM 2: match + verify quotes   │
                        └───────────────────────────────┘              │  • LLM 3: evaluation summary      │
                                        ▲                              │  • persist JSONB / retry          │
                                        │                              └────────────────┬─────────────────┘
                        ┌───────────────────────────────┐                               │ HTTPS (OpenAI-compatible)
                        │  Supabase Storage             │                               ▼
                        │  private bucket: "resumes"    │              ┌──────────────────────────────────┐
                        │  resumes/{application_id}.pdf │              │  OpenRouter Chat Completions      │
                        └───────────────────────────────┘              │  structured JSON output           │
                                                                       └──────────────────────────────────┘
```

One repo → one Docker image → two Render services (`api` web service, `worker` background worker) that share the same image and differ only by start command. Supabase is the only stateful dependency (Postgres incl. JSONB documents + private Storage); OpenRouter is the only outbound third-party service. The worker service can run 1..N instances (`numInstances`); each instance is the same container, and the claim function guarantees a job is processed exactly once.

## 4. Components

### 4.1 Angular SPA (`frontend/`)

- Standalone-component Angular app (routing + auth guard + HTTP interceptor that redirects to `/login` on `401`).
- Screens:
  - **Login** — email + password.
  - **Jobs dashboard** (landing page after login) — job cards with per-state resume counts (`awaiting analysis`, `queued`, `processing`, `processed`, `failed`) and quick actions; create/edit job (title, department, location, description, minimum years of experience, required skills list), open/close.
  - **Job workspace** (job detail) — the main upload/review surface:
    - **Upload zone**: multi-select file picker + drag-and-drop, accepts PDFs; uploads files one request per file with a small client-side concurrency (e.g. 2–3 at a time). A per-file list shows `Uploading…`, `Ready for analysis`, or the rejection reason (wrong type, too large, failed). A file selection is capped (e.g. 20 files per pick; configurable).
    - **Awaiting analysis table**: resumes in `awaiting_analysis` with filename, size, uploaded time, and a **Remove** action (pre-analysis only).
    - **Analyze button**: label reflects the count, e.g. **"Analyze 4 resumes"**. **Disabled when the job has zero resumes in `awaiting_analysis`** (derived from server state, so it stays correct after refresh); **enabled when count ≥ 1**. Shows a busy state while the enqueue request is in flight. On success, the button empties and the progress table takes over.
    - **Progress table / summary**: counts per `processing_state` (`awaiting analysis`, `queued`, `processing`, `processed`, `failed`) and per-application rows; failed rows show the error and a **Retry** action. Polls the job summary (e.g. every 2–3 s) while any resume is `queued` or `processing`, and stops when idle.
  - **Candidates / Applications** — list across all jobs with **search** (case-insensitive match on name, email, current title, and skill names — mechanism in §5.6) and **filters** (job, skill, processing state, review status). No AI-score ranking column.
  - **Application detail** — candidate profile (with total experience vs. the job's `min_experience_years`), resume download, processing state, **stale-results banners** ("Results may be stale — Re-run AI analysis", shown above the match panel when `matches_stale` and/or above the summary when `evaluation_stale`), **skill-match panel** (three columns — **Matched**, **Partial**, **Missing** — with header counts like "4 matched · 1 partial · 2 missing of 7 required"; each matched/partial row shows the verbatim resume quote and "Section · p.N"; skills marked `source: "hr"` show an "Added by HR" tag; missing rows show "No evidence found in the resume"; no percentage or score), evaluation summary with citations, HR edit form for extracted fields/skills, HR-only review-status selector, "Re-run AI analysis" action (with overwrite confirmation).
- Never holds a Supabase key or an LLM key. Talks only to same-origin `/api/*`.

### 4.2 Node.js API (`backend/api/`)

TypeScript, HTTP API, serves the Angular build as static files. Responsibilities:

| Area | Endpoints (indicative) | Notes |
|---|---|---|
| Auth | `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | Seeded HR accounts only; no public signup. Cookie holds the raw opaque token; `sessions` stores only its SHA-256 hash |
| Jobs | `GET/POST /api/jobs`, `GET/PATCH/DELETE /api/jobs/:id` | `skills` saved as a validated JSONB array (`jobs.skills`: trimmed, non-empty, deduped case-insensitively, capped count). `GET /api/jobs/:id` includes per-state resume counts. Editing `skills` does not rewrite applications — staleness is derived from the input hash at read time |
| Upload | `POST /api/jobs/:jobId/resumes` (multipart, **one PDF**) | Validate → store in Storage → create application in `awaiting_analysis`. **Never enqueues.** Returns the created application or a per-file validation error |
| Analyze | `POST /api/jobs/:jobId/analyze` | Calls `enqueue_ready_applications(job_id)` RPC → atomically moves all `awaiting_analysis` resumes for the job to `queued` and inserts `processing_jobs` rows. Idempotent: returns `{ enqueued: n }`; a second click returns `{ enqueued: 0 }` |
| Remove / retry | `DELETE /api/applications/:id` (only while `awaiting_analysis`), `POST /api/applications/:id/reanalyze` (for `failed` or `processed`) | Delete removes Storage object + row. Re-run is a single-application enqueue (full 3-call analysis) |
| Review | `GET /api/applications`, `GET /api/applications/:id` | Search/filter query params; skill filter uses JSONB containment on `applications.skills`; detail returns `skills`, `matches`, `evaluation`, `matches_stale`, `evaluation_stale`, `stale_reasons` |
| HR edits | `PATCH /api/applications/:id` | Edit extracted profile fields and/or the `skills` array (added/edited skills get `source: "hr"`); flags `hr_edited_fields`; does **not** recompute AI output — the next read reports scoped staleness (HR skill edits make the summary stale; matches stay valid) |
| HR status | `PATCH /api/applications/:id/status` | Sets `review_status` only; never touched by AI |
| File | `GET /api/applications/:id/resume` | Streams PDF from private bucket to authenticated user |
| Health | `GET /api/health` | DB reachability; Render `healthCheckPath` |

- Uses `@supabase/supabase-js` with the **secret key** (server-side only).
- Validates every input (schema validation); clear JSON error shape `{ error: { code, message } }`.
- Binds to `[IP_ADDRESS]` on `process.env.PORT` (Render assigns `PORT`; defaults to 3000 locally).
- Upload and Analyze are separate endpoints on purpose: upload never spends LLM credit; Analyze is the single explicit, human-triggered transition into the queue.
- **Auth middleware:** reads the `session` cookie → `sha256(token)` → looks up `sessions` by `token_hash` with `expires_at > now()` → attaches the HR user; otherwise `401`. Logout deletes the `sessions` row (token dead immediately) and clears the cookie.
- **Staleness checks (`matches_stale` / `evaluation_stale`):** when returning an application, the API recomputes two hashes and compares each with its stored value. `matches_inputs_hash` = hash of (job's current `skills` set, `resume_sha256`, `analysis_prompt_version`, `analysis_model`) — exactly what LLM call 2 consumes (call 2 never reads the extracted skills). `evaluation_inputs_hash` = hash of (the same inputs plus the application's current `skills` and `experience` documents) — call 3 is grounded in the extraction, so HR edits to it make only the summary stale. Reasons are derived at read time: `job_skills_changed` (`jobs.updated_at` > `extracted_at`), `extraction_edited` (`hr_edited_fields` includes skills/experience), `prompt_or_model_changed` (stored model/prompt differ from current config). No batch updates are needed when a job's skills are edited. Skill sets are normalised identically in Node and the worker (trim → lowercase → collapse spaces → sort → unique).

### 4.3 Python worker (`worker/`)

Standalone loop started with `python -m worker.main`; exposes no HTTP port. Each instance repeatedly:

1. `claim_processing_job(worker_id)` via Supabase RPC → atomically takes the oldest runnable queued job (`ORDER BY created_at, id`, `FOR UPDATE SKIP LOCKED`). Concurrent instances never receive the same job.
2. Download `resumes/{path}` from the private bucket.
3. Extract text **per page** with **PyMuPDF** (page texts kept in memory for verification); if total text is below a minimum threshold (image-only/scanned PDF), fail with a clear `processing_error`.
4. **LLM call 1 — structured extraction** (JSON schema output):
   - profile: `full_name`, `email`, `phone`, `location`, `links[]`, `current_title`, `total_experience_years`
   - `skills[]`: `skill_name`, `normalized_name`, `source: "ai"`, `evidence_quote`, `evidence_section`, `evidence_page`
   - `experience[]` (roles with dates) for supporting context
5. **LLM call 2 — requirement matching** (JSON schema output): given the job's `skills` list and the resume text, returns one verdict per required skill:
   - `status`: `matched` | `partial` | `missing`
     - `matched` — the resume shows the required skill (clear synonyms and related technologies count)
     - `partial` — some but not all of the requirement is evidenced (e.g. 2 years Python vs 5 required, or "AWS EC2/S3" for a "cloud (AWS)" requirement)
     - `missing` — no evidence in the resume
   - `skill_name` — the required skill as written in the job (snapshot), plus `normalized_name`
   - `candidate_skill_name` — what the resume calls it, if anything
   - `evidence_quote` — verbatim text from the resume (required for `matched` / `partial`)
   - `evidence_section` — `Experience`, `Skills`, `Projects`, `Education`, `Summary`, `Certifications`, …
   - `explanation` — one or two plain-language sentences on why the verdict was reached and, for `partial`, what is missing
6. **Evidence grounding check (Python, deterministic, between call 2 and call 3):**
   - normalise whitespace/case and confirm `evidence_quote` actually occurs in the extracted resume text;
    - derive `evidence_page` from the per-page texts: verification runs on the whitespace/case-normalised concatenated text, and the page is the page where the quote **starts** (the first page whose normalised text contains the quote's opening words), so a quote spanning a page break is attributed to the page it begins on; the UI composes `evidence_location` as `"{evidence_section} · p.{evidence_page}"`;
   - if the quote cannot be found → the verdict is **rejected and downgraded to `missing`** (explanation notes "evidence could not be verified") — a hallucinated match never reaches the UI;
   - `missing` verdicts carry no quote/section/page.
7. **LLM call 3 — evaluation summary:** readable summary grounded strictly in the verified extraction + match table; must not recommend hire/reject or invent facts; must explicitly compare `total_experience_years` against the job's `min_experience_years`; returns `summary` + `evidence[]` citations (each citation is also quote-verified). Stored with `model` and `prompt_version`.
8. **Persist (one atomic single-row update of `applications`):** profile columns, `skills` JSONB, `experience` JSONB, `matches` JSONB, `evaluation` JSONB, `analysis_model`, `analysis_prompt_version`, `matches_inputs_hash`, `evaluation_inputs_hash`, `extracted_at`, `processing_state = 'processed'`; mark job `done`. On failure: record `last_error`, schedule retry (bounded by `max_attempts`), and mark application `failed` with a user-readable error when retries are exhausted. During a Re-run, the previous JSONB results stay in the row and remain displayable until the new results replace them in this final update.

LLM client: OpenAI-compatible `chat/completions` call to OpenRouter (`base_url`, `api_key`, `model` from env) with `response_format` JSON schema and low temperature; the chosen model id must support JSON-schema structured output (tracked in Section 15), and if the provider rejects `response_format` the worker re-issues the call with prompt-embedded JSON instructions as a fallback; the model name and prompt version are recorded per analysis; responses are parsed with **Pydantic** validation and retried on schema mismatch.

**Evidence fields explained:** `evidence_quote` is the exact phrase/sentence copied from the resume that proves a claim (the "receipt"); `evidence_section` + `evidence_page` say where HR can find it (`evidence_location` is their UI display form, e.g. `"Experience · p.1"`). They back every `matched`/`partial` entry in `applications.matches`, the `skills` document, and the summary's citation list. Skills added or edited by HR carry `source: "hr"` and are shown as "Added by HR" (no resume quote required).

### 4.4 Supabase

- **Postgres:** all relational data (users, sessions, jobs, applications, queue) plus **JSONB document columns** — `jobs.skills` (required skills array) and on `applications`: `skills`, `experience`, `matches`, `evaluation` — a **GIN index on `applications.skills` (`jsonb_path_ops`)** for the skill filter, and `SECURITY DEFINER` RPCs for claiming jobs and batch enqueueing. No second database.
- **Storage:** private bucket `resumes`; object key `resumes/{application_id}.pdf`. No public URLs. Downloads go through the authenticated API (or short-lived signed URLs generated server-side).
- **Security posture:** RLS **enabled on every table with no policies for `anon`/`authenticated`**, so only the server-side secret / `service_role` key can read or write. No Supabase anon/publishable key is shipped to the browser. Supabase Auth is **not** used — HR auth is owned by the Node API.

## 5. Key flows

### 5.1 HR login
`POST /api/auth/login` → verify email + password hash → generate random session token → insert `sessions` row with `token_hash = sha256(token)` and `expires_at` → `Set-Cookie: session=<token>; HttpOnly; Secure; SameSite=Lax; Path=/` → all `/api/*` (except login/health) require a valid, unexpired session. Logout deletes the session row (token invalid immediately) and clears the cookie. Login failures return a generic message and are rate-limited.

### 5.2 Job creation
HR submits job details + required skills list → API validates (non-empty title, skills trimmed/non-empty/deduped case-insensitively, capped count) → inserts into `jobs` with `skills` JSONB. The job workspace is now ready to receive resumes.

### 5.3 Batch upload (staging only — no AI yet)
1. On the job workspace, HR selects or drops **many PDFs at once** (e.g. up to 20 per pick; more picks allowed).
2. Angular uploads each file independently to `POST /api/jobs/:jobId/resumes` (2–3 concurrent requests) and shows per-file progress/result.
3. Per file the API: checks MIME + `%PDF-` magic bytes + size limit → creates `applications` row (`processing_state = 'awaiting_analysis'`, `review_status = 'new'`) → uploads PDF to `resumes/{application_id}.pdf`. On storage failure the row is rolled back/deleted.
4. Invalid files are rejected individually with a reason and never create a row; valid files stay in `awaiting_analysis`. Nothing is queued and no LLM call is made.
5. Uploading more files in a later pick simply adds more `awaiting_analysis` rows for the job.

### 5.4 Analyze trigger (explicit, idempotent, parallel-safe)
1. The Analyze button's enabled state comes from the job summary: `awaiting_analysis > 0` → enabled, labelled with the count; `0` → disabled. The API also enforces this server-side.
2. Click → `POST /api/jobs/:jobId/analyze`. The `enqueue_ready_applications(job_id)` RPC runs in a single statement/transaction:
   - `UPDATE applications SET processing_state = 'queued', processing_error = NULL, updated_at = now() WHERE job_id = :job_id AND processing_state = 'awaiting_analysis' RETURNING id`
   - inserts one `processing_jobs` row (`state = 'queued'`) per returned application.
   It returns the number enqueued. A double click or second HR user finds zero `awaiting_analysis` rows → `{ enqueued: 0 }`.
3. The worker pool picks jobs up. With **1 worker instance** resumes are analyzed one after another in upload order; with **`numInstances: 2..N`** on the Render worker service (or `docker compose up --scale worker=N` locally) up to N resumes are analyzed in parallel. No application logic changes — `SKIP LOCKED` plus a partial unique index on active jobs prevents double processing.
4. Angular polls the job summary and application rows while any is `queued`/`processing`; each resume moves to `processed` (results visible) or `failed` (error shown, **Retry** available). HR can keep uploading and click Analyze again for new files while earlier ones are still processing.
5. Failed resumes can be retried individually (`POST /api/applications/:id/reanalyze`), which creates a fresh queue row.

### 5.5 HR review, correction, and stale results
HR edits extracted fields or skills → API saves the edit; edited profile fields are flagged in `hr_edited_fields`; HR-added or HR-replaced skills get `source: "hr"` in the `skills` document (displayed with an "Added by HR" tag). Edits update the candidate profile and skill search immediately.

AI matches and the evaluation summary are **not recomputed on edit and never on page view** — they are read from the stored `matches` / `evaluation` JSONB documents, so the same application always shows the same verified results. Each read derives two scoped staleness flags from the stored input hashes (Section 4.2):
- `matches_stale` — the job's `skills` list changed, or the model/prompt version changed. HR edits to extracted skills do **not** make matches stale (call 2 never reads them);
- `evaluation_stale` — everything that stales matches, plus HR edits to the extracted `skills`/`experience` documents (call 3 is grounded in the extraction).

The detail page shows **"Results may be stale — Re-run AI analysis"** above the affected panels only (match panel and/or summary);
- stored results remain visible and stable until HR acts.

Clicking **Re-run AI analysis** (confirmation dialog: it re-analyzes from the stored PDF and overwrites AI extraction/matches/summary and any HR edits) enqueues the application again (`analyze_resume`, full 3-call pipeline). The application moves `processed → queued → processing → processed` while previous results stay displayed; when the new results are saved, both input hashes are updated and the stale notices clear. A failed re-run keeps the previous results and shows the error with a Retry action.

### 5.6 Search & filter
`GET /api/applications?job_id=&skill=&review_status=&processing_state=&q=` — SQL queries over `applications` and `jobs`: `job_id =`, `review_status =`, `processing_state =`, and **skill filter** via JSONB containment `skills @> '[{"normalized_name":"python"}]'` (PostgREST `cs`, served by the GIN index); this includes HR-added skills. The free-text `q` parameter runs case-insensitive substring matching (`ILIKE`) against the `full_name`, `email`, and `current_title` columns and against `skills::text`, so free-text search covers skill names (including HR-added ones) without a separate index.

## 6. Data model

All primary keys are UUIDs; timestamps are `timestamptz`. Five tables only:

| Table | Purpose | Key columns |
|---|---|---|
| `hr_users` | Seeded HR accounts | `id`, `email` (unique), `password_hash`, `name`, `created_at` |
| `sessions` | Server-side HR sessions (revocable) | `id`, `user_id → hr_users`, `token_hash` (unique), `expires_at`, `created_at` |
| `jobs` | Job openings + required skills | `id`, `title`, `department`, `location`, `description`, **`skills` jsonb** (required skills array), `min_experience_years`, `is_open`, `created_by → hr_users`, `created_at`, `updated_at` |
| `applications` | One candidate's application for one job (candidate profile + **AI output documents**) | `id`, `job_id → jobs`, `resume_path`, `resume_filename`, `resume_size_bytes`, `resume_sha256`, **`processing_state`** (initial `awaiting_analysis`), `processing_error`, `review_status`, profile fields (`full_name`, `email`, `phone`, `location`, `links` jsonb, `current_title`, `total_experience_years`), `resume_text`, **`skills` jsonb**, **`experience` jsonb**, **`matches` jsonb**, **`evaluation` jsonb**, `hr_edited_fields` text[], `matches_inputs_hash`, `evaluation_inputs_hash`, `analysis_model`, `analysis_prompt_version`, `extracted_at`, `created_at`, `updated_at` |
| `processing_jobs` | Durable work queue (created at Analyze / Retry / Re-run) | `id`, `application_id → applications`, `job_type` (`analyze_resume`), `state` (`queued`/`processing`/`done`/`failed`), `attempts`, `max_attempts`, `run_after`, `locked_at`, `locked_by`, `last_error`, `created_at`, `updated_at` |

### JSONB document shapes

```
jobs.skills               → [ "Python", "PostgreSQL", "Docker" ]
                            (display strings; trimmed, non-empty, deduped case-insensitively, capped e.g. 30;
                             sets are normalised for hashing as: trim → lowercase → collapse spaces → sort → unique)

applications.skills       → [ { skill_name, normalized_name, source: "ai" | "hr",
                                evidence_quote, evidence_section, evidence_page } ]

applications.experience   → [ { title, company, start_date, end_date, summary } ]

applications.matches      → { items: [ { skill_name, normalized_name,
                                          status: "matched" | "partial" | "missing",
                                          candidate_skill_name, evidence_quote, evidence_section,
                                          evidence_page, explanation } ],
                              generated_at, model, prompt_version }

applications.evaluation   → { summary, evidence: [ { quote, section, page } ],
                              generated_at, model, prompt_version }
```

- Before analysis, `skills`/`matches`/`evaluation` on `applications` are `NULL`.
- `matches.items[]` holds a **snapshot** of the required skill (`skill_name`, `normalized_name`) instead of a foreign key, so matches stay readable even if the job's `skills` list is later edited (the stale banner flags that case).
- Index: `CREATE INDEX applications_skills_gin ON applications USING GIN (skills jsonb_path_ops);` — supports the `@>` / PostgREST `cs` skill filter (confirmed: Postgres JSONB containment works on nested arrays/objects, and `jsonb_path_ops` GIN supports `@>`).
- Why JSONB and only 5 tables: nested per-skill data is naturally a document; the worker persists all results in one atomic row update; job requirements and candidate skills share one shape; the same Postgres serves queue, auth data and JSONB filtering with one secret and RLS. The former child tables (`job_skills`, `application_skills`, `skill_matches`, `evaluations`) are removed from the core design.

Enumerated states:

- `applications.processing_state`:
  `awaiting_analysis` → (Analyze) → `queued` → `processing` → `processed` | `failed`
  - `failed` → (Retry) → `queued`
  - `processed` → (Re-run AI analysis) → `queued`
  - `awaiting_analysis` → (Remove) → deleted
- `applications.review_status` (**HR-set only**): `new`, `in_review`, `shortlisted`, `on_hold`, `not_moving_forward`
- `matches.items[].status` (AI verdict, after quote verification): `matched`, `partial`, `missing`
- `processing_jobs.state`: `queued` → `processing` → `done` | `failed` (re-queued until `max_attempts`)

Constraints and helper functions:

- `UNIQUE (application_id) WHERE state IN ('queued','processing')` on `processing_jobs` (partial unique index) — one active job per application; hard backstop against double enqueue from double-clicks or racing requests.
- `claim_processing_job(worker_id text)` — `SECURITY DEFINER`, selects the next `queued` job whose `run_after <= now()` ordered by `created_at, id` with `FOR UPDATE SKIP LOCKED`, marks it `processing`, increments `attempts`, and returns the row.
- `enqueue_ready_applications(p_job_id uuid)` — `SECURITY DEFINER`, one atomic statement: moves the job's `awaiting_analysis` applications to `queued` and inserts their `processing_jobs` rows; returns the set/count of enqueued application ids.
- `enqueue_application(p_application_id uuid, p_allowed_states text[])` — same atomic pattern for single-application Retry/Re-run; rejects if an active job already exists or state is not allowed.

## 7. LLM integration and explainability

- **Provider:** OpenRouter via the OpenAI-compatible Chat Completions endpoint. Env-configurable: `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`.
- **LLM calls only happen after the HR-triggered Analyze / Retry / Re-run** — never at upload time and never on a page view (3 calls per analysis).
- **Three focused calls per analyzed resume**, each with its own JSON schema, Pydantic validation, and one repair retry on invalid JSON:
  1. profile + skills extraction (job-independent)
  2. requirement matching (per required skill in `jobs.skills`: `matched` / `partial` / `missing` + quote + section + explanation)
  3. evidence-cited evaluation summary
- **Quote grounding:** verdicts from call 2 are accepted only if the returned quote occurs in the PyMuPDF text (whitespace/case-normalised); the page number is derived deterministically from the per-page text; rejected quotes are downgraded to `missing`. The summary's citations get the same check.
- **Prompt principles:** evidence-only extraction (verbatim quotes), explicit "say unknown rather than guess", clear `partial` rule (some years vs required years, or partial breadth of a requirement), synonyms and closely related technologies allowed, no hire/reject recommendations, no ranking, no protected-trait inference, low temperature.
- **Persisted, stable results:** verified matches and the evaluation summary are stored in `applications.matches` / `applications.evaluation` with `generated_at`, `model`, `prompt_version`. The detail page reads these documents and never re-calls the LLM; freshness is reported as scoped `matches_stale` / `evaluation_stale` flags by comparing input hashes.
- **Display (core):** Matched / Partial / Missing columns + counts. No percentage, weighted score, or confidence number is shown; no candidate is sorted by AI verdicts. (Simple/configurable percentage is a deferred bonus.)
- **Explainability:** every matched/partial skill carries its verified resume quote and "Section · p.N"; the evaluation summary carries verified citations; model name and prompt version are stored with each assessment so results are reproducible/auditable.
- **Guidance only:** the LLM output never changes `review_status`; the UI labels AI output as a draft for HR review; the candidate list is not sorted by AI score.
- **Privacy note:** resume text is sent to the configured LLM provider for analysis; documented in the README. Only synthetic resumes are used for the demo.

## 8. Security, privacy, and error handling

- **Secrets:** server-side env vars only (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`, `HR_SEED_EMAIL`, `HR_SEED_PASSWORD`). `.env` is git-ignored; `.env.example` lists names only. No secret is ever embedded in the Angular bundle.
- **Data access:** all candidate data sits behind the authenticated Node API. RLS deny-by-default; private storage bucket; no anon key in the browser. PDFs are proxied by the API or served through short-lived signed URLs.
- **Upload hardening:** PDF MIME + magic bytes, size limit, single file per request, server-generated storage keys, no trust in client filenames. Batch limits (max files per selection, max concurrent uploads) enforced client-side and the per-file limits enforced server-side.
- **Analyze hardening:** the server never trusts the button state — it enqueues only rows currently in `awaiting_analysis` for that job, rejects non-owners/nonexistent jobs, and the partial unique index makes double enqueue impossible.
- **Input validation & errors:** schema validation on every endpoint, consistent JSON error envelope, no stack traces or upstream LLM errors leaked to the UI; failed processing is surfaced as a readable application state with a retry action.
- **Login hardening:** bcrypt/argon2 password hashes (seed-time only), generic error messages, per-account/IP rate limiting, session expiry, `HttpOnly`/`Secure`/`SameSite=Lax` cookies, only the SHA-256 hash of the session token stored in the DB, logout deletes the row. **Deployment note:** `Secure` cookies are silently dropped over plain HTTP on non-localhost hosts — the README documents that LAN/phone testing over `http://<lan-ip>:3000` breaks login; test on `localhost` or serve over HTTPS.
- **LLM failure handling:** timeouts, bounded retries with backoff, schema-repair retry, quote-verification downgrade instead of failing the whole resume, record `last_error`, mark application `failed` after `max_attempts` (previous results of a failed re-run stay visible).

## 9. Packaging and deployment

### 9.1 One Dockerfile, two start commands

Multi-stage `Dockerfile` at the repo root:

1. **`frontend-build`** (Node) — install Angular deps, production build.
2. **`api-build`** (Node) — install API deps, TypeScript build.
3. **`runtime`** (Python slim + Node runtime copied in) — Python venv with worker deps, API build output, Angular `dist/` static files, non-root user.
   - Default `CMD`: start the Node API (serves Angular + `/api`; binds to `[IP_ADDRESS]:$PORT`, default 3000 locally).
   - Worker: same image, overridden command `python -m worker.main`.

Local: `docker compose up` runs two services (`api`, `worker`) built from the same Dockerfile with different `command` and a shared `env_file: .env`; scale the pool with `docker compose up --scale worker=2`. Supabase stays remote for both local and deployed runs (one project).

### 9.2 Render (Blueprint)

`render.yaml` at the repo root defines two Docker services from the same repository and Dockerfile:

| Service | Blueprint shape | Plan | Command |
|---|---|---|---|
| `api` | `type: web`, `runtime: docker`, `dockerfilePath: ./Dockerfile`, `healthCheckPath: /api/health` | **Free** (spins down after 15 min idle, ~1 min cold start, 750 instance hours/month) | Dockerfile default `CMD` — Node API + Angular static files on `$PORT` |
| `worker` | `type: worker`, `runtime: docker`, `dockerfilePath: ./Dockerfile` | **Starter** (0.5 CPU / 512 MB, ~$7/mo — Render offers no free Background Workers) | `dockerCommand: python -m worker.main` (no public ingress) |

- Secrets are Blueprint `envVars` with `sync: false` (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`, `HR_SEED_EMAIL`, `HR_SEED_PASSWORD`); values are entered once in the Render dashboard when the Blueprint is applied.
- Deploys trigger automatically on pushes to `main`. In Render: **New → Blueprint → select the GitHub repo** → Render reads `render.yaml` → prompts for the secret env vars → applies.
- The worker keeps polling Supabase regardless of API spin-down; the first HR visit after 15 idle minutes waits ~1 min for the API to wake (documented in README). Changing `api`'s `plan` to the paid Starter plan ($7/mo) removes cold starts with a one-line edit.
- Angular is served by the API service (same origin), so no separate static site or CORS config is needed. Parallel analysis = raise the worker's `numInstances` (each extra Starter instance ≈ +$7/mo).

### 9.3 Repository layout (target)

```
ergode-resume-screener/
├─ architecture.md
├─ README.md
├─ render.yaml               # Render Blueprint (api web service + worker background worker)
├─ Dockerfile
├─ docker-compose.yml
├─ .env.example
├─ .gitignore
├─ frontend/                 # Angular SPA
├─ backend/
│  └─ api/                   # Node.js + TypeScript API
├─ worker/                   # Python worker
│  ├─ worker/                # package (main.py, extraction.py, matching.py, evidence.py, llm.py, db.py)
│  └─ requirements.txt
├─ supabase/
│  ├─ migrations/            # schema (incl. JSONB docs + GIN index), RPCs, RLS, storage bucket
│  └─ seed/                  # HR user seed + synthetic demo data scripts
├─ sample-resumes/           # synthetic PDFs for demo/tests
└─ docs/                     # screenshots, recordings, submission notes
```

## 10. Limitations and assumptions

- **In scope:** the 7 functional requirements and the 5 acceptance-checklist items, including batch job-scoped upload with explicit Analyze trigger, HR correction of extracted fields, and evidence-backed matched/partial/missing skills.
- **Upload is job-scoped:** resumes are uploaded from a job workspace, so every application is bound to one job and matching uses that job's required skills. A global "upload then pick a job" flow is not in core.
- **Analyze applies to all `awaiting_analysis` resumes of that job** (not just the last upload batch). A per-batch selection would need an `upload_batch_id` column — deliberately skipped for simplicity.
- **Removing a resume** is only allowed before analysis (`awaiting_analysis`); afterwards use HR status rather than deleting audit-able candidate data.
- **Job required skills live in `jobs.skills` JSONB** (no `job_skills` child table): blank/duplicate validation and the skills cap are enforced by API schema validation, not DB constraints. Matches snapshot `skill_name`/`normalized_name`, so they remain readable if job requirements change (flagged stale).
- **AI output is stored as JSONB documents inside Supabase Postgres** — not in a separate document database. Filtering by skill uses a GIN-indexed JSONB containment query.
- **AI matching, not a rule engine:** verdicts come from LLM call 2 and are guarded by verbatim quote verification. A verdict the model cannot quote from the resume is downgraded to `missing`, so skills that are only implied by context can be false negatives; `explanation` records why.
- **No percentage or weighted score in core:** the UI shows Matched / Partial / Missing columns + counts only. Simple or configurable match percentage/weights remain a deferred bonus.
- **Results are never recomputed on page view.** Stored matches/evaluation stay stable; staleness is derived at read time from two scoped input hashes (Section 4.2) and HR decides when to re-run. There is no automatic background refresh job.
- **HR edits do not update the match panel:** editing extracted skills updates the profile and skill search; the Matched/Partial/Missing panel stays valid (matches never consumed the extracted skills), while the summary shows its stale notice until HR re-runs.
- **Re-run AI analysis overwrites** prior AI extraction/matches/summary and any HR edits (HR confirms first; the resume is re-analyzed from the stored PDF with all 3 calls).
- **Stale notice after job skill edits applies to every processed application of that job**, because `matches_stale` is derived from the job's current skills at read time.
- **Sessions are server-side and revocable** (hashed opaque token in `sessions`, one indexed lookup per authenticated request). No "remember me", no refresh-token rotation, no multi-device session management UI in core.
- **Deferred bonuses:** match percentage / per-skill weights, HR override of match verdicts, duplicate-resume detection (the stored `resume_sha256` is the seed for it later), role-specific interview questions.
- **Scanned / image-only PDFs** are not OCR-processed in core; they upload successfully but fail analysis with an explicit message and a Retry option.
- **Single HR role:** any authenticated HR user can see all candidates; no per-owner scoping in core.
- **No public signup / password reset / email flows**; HR accounts are seeded by script.
- **Supabase free plan** projects pause after a week of inactivity — noted in the README with how to resume.
- **Render free web service** spins down after 15 minutes idle and takes ~1 min to wake; the worker is paid and always on. Upgrade the `api` plan to Starter if cold starts are undesirable during review.
- **LLM cost/latency:** one analyzed resume triggers three LLM calls (extract, match, summary); resume text is length-capped before sending. Page views and refreshes cost nothing. Parallel workers multiply concurrent LLM calls — start with one worker; raise `numInstances` only as needed.

## 11. Requirement traceability

### Functional requirements → implementation

| # | Requirement | Where it lives |
|---|---|---|
| FR1 | HR login and dashboard | `hr_users` + `sessions`, `POST /api/auth/login`, Angular Login screen + auth guard; **Jobs dashboard** as the landing page with per-job state counts |
| FR2 | Create and manage job openings with required skills and experience | `jobs` (required skills in `skills` JSONB, `min_experience_years`), `/api/jobs/*`, Angular job form in the job workspace; experience compared on application detail (claimed vs. required) and called out in the evaluation summary |
| FR3 | PDF resume uploads | Job workspace upload zone (batch, multi-select/drop), `POST /api/jobs/:jobId/resumes`, private Supabase Storage bucket `resumes` |
| FR4 | Extract candidate details (name, contact, experience, skills) | Worker LLM call 1 (structured JSON), persisted to `applications` profile columns + `skills` / `experience` JSONB |
| FR5 | Compare extracted skills with job requirements; show matched and missing skills | Worker LLM call 2 (per required skill in `jobs.skills`: `matched` / `partial` / `missing` + quote + section + explanation) → Python quote-grounding check → persisted in `applications.matches` JSONB → application-detail **Matched / Partial / Missing** columns + counts |
| FR6 | Display candidate profiles and application status | `applications` profile fields, Candidates/Applications list, application detail; HR-set `review_status` badge |
| FR7 | Search and filter by job, skills, status | `GET /api/applications?job_id=&skill=&review_status=&processing_state=&q=`; skill filter via JSONB containment on `applications.skills` (GIN index), Angular filter bar |
| FR8 | Readable evaluation summary with resume evidence | Worker LLM call 3 (JSON schema with quote-verified citations), persisted in `applications.evaluation` JSONB, application-detail summary panel with evidence list |

### Acceptance checklist → implementation

| Acceptance item | Implementation | Verified by |
|---|---|---|
| HR can create a job and upload a PDF resume | Job form → job workspace → upload → **Analyze** button → results | Tests J2, J3, J4, J5 |
| Extracted fields can be reviewed and corrected | Application-detail edit form → `PATCH /api/applications/:id` → `hr_edited_fields` flag + "edited by HR"/"Added by HR" (`source: "hr"`) markers; scoped stale banners (`matches_stale` / `evaluation_stale`) when inputs changed; Re-run with confirmation regenerates | Test J6 |
| Skill matches show the evidence used and identify missing requirements | `applications.matches.items[]` with `status` + `evidence_quote` + `evidence_section`/`evidence_page` shown per skill; matched/partial quotes verified against resume text; **Missing** column for unmet requirements; summary cites verified evidence | Test J5 |
| Candidate data is accessible only to authorized users | Auth middleware on every `/api/*` except login/health; `HttpOnly` session cookie; server-side hashed session tokens with expiry and logout revocation; RLS deny-by-default; private bucket; PDFs streamed only via authenticated API; no Supabase/LLM key in Angular | Tests J1, J9 |
| Decision support only — no automatic reject or rank | `review_status` is HR-set only; no percentage/AI score and no AI-score sorting anywhere; Matched/Partial/Missing columns + counts only; prompts forbid hire/reject recommendations; AI output labelled as draft for HR review | Tests J5, J6 |

### Other challenge constraints → implementation

| Constraint | How it is met |
|---|---|
| Synthetic data only | `sample-resumes/` synthetic PDFs + seeded demo HR account; README states this |
| Validate inputs and handle errors | Per-file upload validation (MIME + `%PDF-` magic bytes + size), schema validation on every endpoint (incl. job skills dedupe/cap), visible per-file and per-application errors, retries with `last_error` |
| Protect secrets | Server-side env vars only on Render (Blueprint `sync: false` + `generateValue`); `.env` git-ignored; `.env.example` lists names only; no keys in Angular bundle |
| Test main journeys | Test plan (Section 12) executed locally against Docker and against the deployed URL |
| Understand the code | Stack is Angular + Node.js/TS + Python, all familiar; `architecture.md` + README explain each component and flow |

## 12. Test plan (main user journeys)

Run against the Docker stack locally, then repeat the critical paths (J1, J3–J7) against the deployed Render URL. Use the browser automation tooling for UI journeys/screenshots and HTTP calls for API-level checks.

| ID | Journey | Pass criteria |
|---|---|---|
| J1 | **Auth & access control** | Unauthenticated `/api/jobs` → 401 and UI redirects to `/login`; wrong password → generic error; valid seed credentials → cookie session and dashboard; logout → session row deleted and the old cookie is rejected |
| J2 | **Create / edit job** | Create job with title, min experience, several required skills; validation rejects empty title / blank skills / case-insensitive duplicate skills ("Python" + "python" → one) and caps the list; `jobs.skills` stored as JSONB array; job appears on dashboard; edit and close work |
| J3 | **Batch upload (staging)** | Select several PDFs plus one invalid file; valid files become `awaiting_analysis`, invalid one shows rejection reason and creates no row; **Analyze disabled at 0 ready, enabled with correct count at ≥ 1**; refresh preserves state; Remove works only pre-analysis |
| J4 | **Analyze trigger** | Click Analyze → `{enqueued: N}`; immediate second click → `{enqueued: 0}`; statuses progress `queued → processing → processed`; optional local `--scale worker=2` shows two resumes processing concurrently without double claims |
| J5 | **Evidence-backed results** | Processed application shows extracted name, email, phone, experience, skills; **Matched / Partial / Missing columns + counts** (e.g. "4 matched · 1 partial · 2 missing of 7 required") and **no percentage/score**; every matched/partial quote exists verbatim in the resume text and shows "Section · p.N"; missing rows state no evidence found; evaluation summary is readable, cites resume evidence, contains no hire/reject recommendation; reloading the page returns identical results with no new LLM call |
| J6 | **Human correction, staleness & oversight** | Edit a field/skill → saved with "edited by HR" / "Added by HR" markers and `hr_edited_fields`; edits survive reload; after editing skills (or after editing the job's `skills` on another page) the detail page shows **"Results may be stale — Re-run AI analysis"** while the stored Matched/Partial/Missing panel stays unchanged; HR status change persists and is never overwritten by the worker; Re-run asks for confirmation, shows progress while previous results stay visible, and clears the stale notice with fresh results |
| J7 | **Search & filter** | Filter by job, by skill (including an HR-added skill), by processing state, by review status; text search by name/email/skill; combined filters return correct rows |
| J8 | **Failure & retry** | Image-only PDF → uploads fine, analysis ends `failed` with readable error and Retry action; simulated LLM failure in any of the 3 calls → bounded retries recorded in `last_error`, then `failed`; Retry re-queues and can succeed; a failed Re-run keeps the previous results visible with the error |
| J9 | **Privacy / secrets** | Angular bundle and network responses contain no Supabase secret, no LLM key; publishable key cannot read tables or bucket objects (RLS denies, bucket private); unauthenticated resume download rejected; session token stored only as a hash in `sessions` |
| J10 | **Deployed smoke test** | Login, job create, batch upload, Analyze, results, edit, filter all work on the live Render URL with secrets supplied via Blueprint env vars |

## 13. Implementation plan (6-hour build order)

Total ≈ 5h 20m of build work + 40m buffer. Steps are ordered so the system is testable as early as possible; the owner supplies keys/credentials at the marked points without blocking earlier steps.

| Phase | Time | Work | Done when |
|---|---|---|---|
| P0 — Scaffold | 15m | Git init; monorepo layout from Section 9.3; `.gitignore`, `.env.example`, README skeleton; create public GitHub repo `ergode-resume-screener` under `akashjpal`; first push (with `architecture.md`) | Repo exists on GitHub with the plan committed |
| P1 — Supabase schema | 30m | SQL migrations: **5 tables** — `hr_users`, `sessions`, `jobs` (with `skills` JSONB), `applications` (JSONB docs + GIN index on `skills`), `processing_jobs`; constraints, partial unique index, RPCs (`claim_processing_job`, `enqueue_ready_applications`, `enqueue_application`); RLS enabled with no anon/authenticated policies; create private bucket `resumes`; seed script that hashes and inserts the HR user | Migrations applied to the Supabase project; a synthetic row can be enqueued, claimed, and completed via SQL; JSONB `@>` skill filter returns expected rows |
| P2 — Node API | 60m | Project setup, env config, Supabase admin client; auth (login/logout/me, hashed session token lookup, guard, rate limit); jobs CRUD with validated `skills` JSONB; upload endpoint (validate, Storage, `awaiting_analysis`); analyze endpoint; applications list/detail/search/filter (JSONB skill filter) + scoped `matches_stale`/`evaluation_stale` computation; edits (`skills` array with `source: "hr"`), status, re-run, remove; resume streaming; health; bind `[IP_ADDRESS]:$PORT` | API smoke: login → create job → upload 2 PDFs → analyze returns 2, second analyze returns 0 → filters work → edit skills flags `evaluation_stale` (matches stay valid) → unauth gets 401 |
| P3 — Python worker | 60m | venv + deps (`supabase`, `pymupdf`, `openai`/`httpx`, `pydantic`); claim loop; Storage download; per-page PyMuPDF extraction; OpenRouter client (JSON schema, fallback to prompt-embedded JSON, Pydantic validation + repair retry); **3 prompts** (extraction, requirement matching with quote evidence, evaluation summary); Python quote-grounding check (quote must exist in text; derive page — a page-spanning quote attributes to its starting page; downgrade unverified to missing); **single-row JSONB persist** of `skills`/`experience`/`matches`/`evaluation` + `matches_inputs_hash`/`evaluation_inputs_hash`; retry/backoff/failure states | **Needs new OpenRouter key + model id (must support JSON-schema structured output).** Two uploaded PDFs become `processed` with profile, skills, matched/partial/missing verdicts with verified quotes + page, and summary stored as JSONB; an image-only PDF ends `failed` with a readable error |
| P4 — Angular SPA | 70m | Standalone app + routing + auth guard + interceptor; Login; Jobs dashboard; job workspace (upload zone with per-file progress, awaiting table, Analyze button with count + disabled state, progress table with polling, retry); Candidates list with search/filters; application detail (profile with experience comparison, **Matched / Partial / Missing match panel** with quotes + "Section · p.N", summary, edit form, **scoped stale banners**, status select, re-run confirm) | All journeys J1–J7 pass in the browser against the local API |
| P5 — Docker + E2E | 30m | Multi-stage `Dockerfile`; `docker-compose.yml` (`api` + `worker`, shared `.env`); synthetic resume PDFs + sample job definitions; build, run, execute test plan J1–J9 locally; capture screenshots | `docker compose up` serves the full app; J1–J9 pass (J10 pending deploy) |
| P6 — Deploy to Render | 30m | `render.yaml` Blueprint (`api` web service on Free + `worker` background service on Starter, same Dockerfile, `dockerCommand`, `sync: false` secrets); create Blueprint from the GitHub repo in Render dashboard; enter secrets; run J10 | Live `onrender.com` URL serves the app; batch upload → Analyze → evidence results works end-to-end (worker stays active while API may cold-start) |
| P7 — Docs & submission pack | 25m | README: prerequisites, setup, env vars, DB setup/migrations/seed, run instructions (Docker + local dev), Render deploy notes + cold-start note, architecture overview + data model link, AI tools used, known limitations/incomplete features/assumptions, demo HR credentials; screenshots/recording in `docs/`; final push | Submission checklist (Section 14) complete |

**Parallelisation:** P4 (Angular) can proceed against the endpoint contract in Section 4.2 while P3 (worker) is being tested. **Critical dependencies:** Phase P1 before P2/P3 integration; new OpenRouter key before P3 ends; Supabase URL + secret key before P2 smoke; Render access (connect GitHub repo in Blueprint) before P6.

## 14. Submission deliverables checklist

| Deliverable | Where it lives | Status |
|---|---|---|
| Live application URL | Render (`api` web service on `onrender.com`; `worker` background service) — documented in README | Pending deploy |
| Local run instructions | README → Docker quick start (`docker compose up`) + manual dev setup | Pending |
| Git repository URL | `https://github.com/akashjpal/ergode-resume-screener` (public) | Pending P0 |
| README: prerequisites, setup, env vars, DB setup, run instructions | `README.md` | Pending P7 |
| Screenshots / short screen recording of main workflows | `docs/` (login, job create, batch upload + Analyze, Matched/Partial/Missing results with evidence, correction + stale notice + re-run, search/filter) | Pending P5 |
| List of AI tools used + how | README section (coding assistant used; OpenRouter model used for resume extraction, matching, summary) | Pending P7 |
| Architecture overview + database schema / data model | `architecture.md` (Sections 3–6) + `supabase/migrations/` | Architecture done; migrations pending P1 |
| Known limitations, incomplete features, assumptions | `architecture.md` Section 10 + README summary | Done in architecture; mirror into README |
| Synthetic sample data | `sample-resumes/`, seeded HR account, demo job definitions | Pending P5 |

## 15. Open items before implementation finishes

| Item | Owner | When needed |
|---|---|---|
| New OpenRouter API key + chosen model id (must support JSON-schema structured output; fallback documented in §4.3) | Owner | Before P3 worker testing |
| Supabase project URL + secret key; run migrations/seed | Owner provides, build applies | Before P2 API smoke |
| Render Blueprint creation from the GitHub repo; enter secret env vars in dashboard | Owner | Before P6 deployment |
| Synthetic resume PDFs (several per job, for batch demo) | Build | Before P5 end-to-end testing |
