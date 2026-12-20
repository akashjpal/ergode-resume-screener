# AI-Powered Resume Screening & Recruitment Platform

> Ergode Vibe Coder Challenge 6 submission — a recruitment tool that helps HR users organize candidates, compare resumes against job requirements with evidence-backed skill matching, and review an AI-generated evaluation summary. **Decision support only** — the app never rejects or ranks candidates automatically.

## 🌐 Live application

**URL:** https://ergode-resume-screener.onrender.com/

**Test HR credentials:**

```
Email:    hr+1@gmail.com
Password: test-password
```

## What it does

1. HR logs in and creates **job openings** with required skills and a minimum experience requirement.
2. Resumes are uploaded as **PDFs** (drag-and-drop, batch) from a job workspace.
3. Clicking **Analyze** queues every uploaded resume. A background worker processes each one:
   - **Extraction** — name, contact, links, skills (each with a verbatim quote + page from the resume), and experience.
   - **Skill matching** — each required skill gets a `matched`/`missing` verdict. Exact name matches are resolved in code (deterministic, zero AI); the rest are judged by the AI, which may count synonyms ("Postgres" ↔ "PostgreSQL").
   - **Evaluation** — a factual, evidence-cited summary comparing the candidate against the job's requirements.
4. Every AI claim of substance is **grounded**: quotes are re-verified against the extracted PDF text before anything is persisted, so fabricated evidence cannot reach HR.
5. HR reviews results, corrects extracted fields (edits are flagged "edited by HR"), sets a review status, and can re-run the AI analysis when inputs change.

## Technology stack (and why)

| Layer | Technology | Why |
|---|---|---|
| Frontend | Angular 20 (standalone components, signals), plain SCSS | Single-SPA HR tool; typed templates; no UI framework lock-in |
| API | Node.js + Express + TypeScript + Zod | Small, explicit REST API with strict schema validation |
| Database / Storage / Auth backend | Supabase (Postgres) | Managed Postgres with JSONB (AI documents), RLS deny-by-default, private storage bucket |
| AI worker | Python 3.13, **Google ADK** graph workflow, LiteLLM → OpenRouter | The 3-step analysis runs as one ADK `Workflow` (LLM agents + Python function nodes) so the pipeline is inspectable; OpenRouter keeps the model provider swappable |
| Deployment | Docker (multi-stage), Render | **One container serves the built SPA + API and runs the worker process** — deployed as a single Render web service |

## Architecture overview

```
Browser (Angular SPA)
   │  /api (same-origin)
   ▼
Node/Express API ──── Supabase Postgres (hr_users, sessions, jobs,
   │  uploads            applications, processing_jobs)
   ▼                      ▲
Supabase Storage (private 'resumes' bucket)
                          │
Python worker (ADK pipeline) — claims queued jobs via a Postgres RPC,
  downloads the PDF, runs the 3-step LLM pipeline, persists results
```

- **Work queue**: `processing_jobs` table + `FOR UPDATE SKIP LOCKED` claim RPC (safe for multiple workers), retry with exponential backoff, per-application state also mirrored onto `applications.processing_state` for the dashboard.
- **Consistency/staleness**: content-hash fingerprints (`matches_inputs_hash`, `evaluation_inputs_hash`, computed identically in TypeScript and Python) detect when job requirements, the resume file, the model, or HR edits change after an analysis — the UI flags affected sections as *Stale* and re-runs only process what actually changed.
- **Trust chain**: extraction → matching → evaluation is sequential, with each step's evidence verified against the PDF text before persistence.

### Data model (Postgres)

| Table | Purpose |
|---|---|
| `hr_users` | HR accounts (bcrypt password hashes) |
| `sessions` | revocable sessions; stores only the SHA-256 of the session token |
| `jobs` | job openings; required skills (JSONB), min experience |
| `applications` | one candidate per job: profile columns + `skills` / `experience` / `matches` / `evaluation` JSONB documents, staleness hashes, `processing_state`, HR-set `review_status`, `hr_edited_fields` |
| `processing_jobs` | durable work queue (state, attempts, locks, run-after, last error) |

## Running locally

**Prerequisites:** Node 20+, Python 3.11+, npm, a free Supabase project (or any Postgres), an OpenRouter API key.

1. **Clone & install**
   ```bash
   git clone https://github.com/akashjpal/ergode-resume-screener.git
   cd ergode-resume-screener
   (cd backend/api && npm install)
   (cd frontend && npm install)
   python3 -m venv worker/.venv && worker/.venv/bin/pip install -r worker/requirements.txt   # Windows: worker\.venv\Scripts\pip
   ```
2. **Configure** — copy `.env.example` → `.env` (repo root) and fill in:
   `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL`, `HR_SEED_EMAIL`, `HR_SEED_PASSWORD`.
3. **Database setup** — run `supabase/migrations/001_tables.sql`, `002_rpcs.sql`, `003_storage.sql` in the Supabase SQL editor, then `supabase/seed/seed.sql` (set your chosen HR email/password in its `DO` block) to create the HR account and storage bucket.
4. **Run** (3 terminals from the repo root):
   ```bash
   (cd backend/api && npm run dev)          # API on :3000
   (cd frontend && npm start)               # Angular dev server on :4200, proxies /api
   worker/.venv/Scripts/python.exe -m worker.main   # worker loop (Windows venv path)
   ```
   Open http://localhost:4200 and log in with your seeded HR account.
5. **Docker alternative:** `docker compose up --build` builds one image running the API + served SPA; the worker service runs `python -m worker.main` from the same image.

## Testing

- `scripts/test_logic.py` — offline unit tests of the deterministic pipeline parts (no LLM, ~1s).
- `scripts/test_pipeline.py --check|--run|--pdf` — one-command live pipeline checks (read-only).
- `sample-resumes/` — synthetic sample PDFs for demos; **no real personal data is used anywhere**.

## Known limitations

- `total_experience_years` is an AI estimate derived from the employment history; date-span reasoning can be imprecise (planned: compute deterministically from parsed role dates).
- A worker killed mid-run leaves its queue row locked indefinitely (stale-lock recovery is planned; retries cover clean failures).
- The matching agent still runs (as a no-op) when every required skill already matched in code.
- No pagination server-side; lists are filtered client-side (fine at challenge scale).
- LLM output is not fully deterministic even at temperature 0; the hash-based skip-guard ensures identical inputs never regenerate, and evidence grounding prevents fabrication.

## AI tools used

This project was built with **Claude Code** (Anthropic's agentic CLI, running Claude-family and GLM models via OpenRouter). AI was used for: planning the architecture and implementation phases, generating the application code, diagnosing and fixing bugs (root-cause analysis first), writing tests, and drafting documentation. All code was reviewed by the author, who understands and can explain the codebase — the architecture rationale and every module's role are documented in `architecture.md` and `CONTEXT_MAP.md`.
