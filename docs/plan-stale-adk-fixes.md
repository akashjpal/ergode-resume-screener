# Plan — Stale indicators fix, ADK graph workflow, and UI/API fixes

## Context

The resume screener works end-to-end (upload → analyze → results), but five issues came up during testing:

1. **Stale indicator never appears** after HR edits extracted data. Two independent bugs:
   - **UI:** `StaleBannerComponent` renders only when `reasons().length > 0 || always()`. The detail page guards with `@if (app()?.evaluation_stale)` but passes only `[reasons]="app()?.stale_reasons || []"`, and the API only ever emits one reason (`job requirements changed`). An HR skill edit sets `evaluation_stale=true` (verified in DB) but leaves `stale_reasons` empty → the banner renders nothing.
   - **Hash contract broken:** `evaluation_inputs_hash` is always "stale". The worker hashes the skills/experience docs in Python dict key order, but Postgres **JSONB reorders object keys** (`source, skill_name, evidence_page, …`). Verified numerically: recompute with worker key order == stored hash; recompute from DB order differs. So every processed row reports `evaluation_stale=true` even untouched.
2. **Model/prompt provenance line** under the Evaluation summary ("Model … · prompt v1") was added by us — user wants it **removed from UI** (keep it stored in DB for auditability).
3. **Google ADK graph workflow** — user wants the worker's 3-step pipeline (extraction → matching → evaluation) implemented with Google ADK 2.x **graph `Workflow`** (not deprecated `SequentialAgent`), keeping OpenRouter via `LiteLlm`.
4. **Profile links** (LinkedIn, GitHub, portfolio) render inline concatenated with no separators → make a **bulleted list, one link per line**.
5. **Candidates search box / skill filter returns 400** `{"error":"Invalid query parameter"}`. Bug in `GET /api/applications` validation: the combined `typeof skill !== 'string' || typeof q !== 'string'` check treats `undefined` as invalid, so any single search param fails (verified: `q=python` → 400, `job_id` → 200).

Decisions confirmed with user: stale scope stays **skills/experience edits only** (matches architecture contract); ADK agents use **OpenRouter via LiteLlm** with existing `.env` vars; "GraphQL" = ADK graph workflow.

---

## 1. Stale indicators + hash contract fix

### 1a. Canonical hash JSON (order-insensitive) — contract v2
- `backend/api/src/staleness.ts`: add a recursive `canonicalStringify(value)` (objects: keys sorted with default `.sort()`, arrays keep order, primitives via `JSON.stringify`) and use it in `computeMatchesInputsHash` and `computeEvaluationInputsHash` instead of plain `JSON.stringify`. Update the header contract comment.
- `worker/worker/pipeline.py`: `_canonical_json` → `json.dumps(obj, sort_keys=True, separators=(',', ':'), ensure_ascii=False)`. Both hashes use it.
- Result: key order in JSONB no longer matters; both sides agree on docs read back from Postgres. (Hashed docs contain only strings/ints/nulls/bools — no floats — so JS/Python number formatting agrees.)
- Both hashes change for existing rows → add one-off backfill `scripts/backfill_hashes.py` (service key from root `.env`): for each processed application recompute `matches_inputs_hash` (using job.skills, resume_sha256, and the **stored** `matches.model` / `matches.prompt_version`) and `evaluation_inputs_hash` from stored `skills`/`experience` docs with the new canonicalization, then UPDATE. No LLM calls. Print before/after flags.

### 1b. Stale reasons always populated when a flag is true
- `backend/api/src/staleness.ts` `deriveStaleReasons()`: keep existing `job requirements changed`; additionally:
  - if `matchesStale && !jobRequirementsChanged` → push `'analysis inputs changed'` (e.g. prompt/model changed).
  - if `evaluationStale` → push `'extracted skills or experience changed since analysis'`.
- Detail endpoint and PATCH already spread `stalenessFor(...)` into the response (verified), so the frontend receives fresh flags + reasons immediately after save.

### 1c. Where the stale indicator shows (UI)
- `frontend/src/app/pages/applications/application-detail.component.html`:
  - Pass `[always]="true"` to `<app-stale-banner>` in both guarded spots (belt & braces).
  - Add a small amber **"Stale" pill** beside the section heading when the corresponding flag is true: next to **Skill match** (`matches_stale`) and next to **Evaluation summary** (`evaluation_stale`).
  - Banner stays above the affected section: matches banner above the Matched/Partial/Missing columns; evaluation banner above the summary text.
- `application-detail.component.scss`: styles for `.stale-pill` (amber pill, small, uppercase).

### Files
`backend/api/src/staleness.ts`, `worker/worker/pipeline.py`, `frontend/src/app/pages/applications/application-detail.component.html` + `.scss`, new `scripts/backfill_hashes.py`.

---

## 2. Remove model/prompt provenance line from UI

- `application-detail.component.html`: delete the `<p class="muted small provenance">Model {{ evaluation()?.model }} · prompt …</p>` line.
- `application-detail.component.scss`: drop the now-unused `.provenance` rule.
- Keep `analysis_model`, `analysis_prompt_version`, `matches.model/prompt_version`, `evaluation.model/prompt_version` in DB and in API responses (audit + staleness hashing rely on them).

---

## 3. Google ADK graph workflow for the worker

Replace the hand-rolled 3-call orchestration with **ADK 2.x graph `Workflow`** (`google-adk` latest 2.17.x, requires Python ≥3.11 — Docker python3.11 and local 3.13.5 both OK; docs at adk.dev/graphs/, adk.dev/agents/models/litellm/). Model: `LiteLlm(model="openrouter/<LLM_MODEL>", api_key=LLM_API_KEY, api_base=LLM_BASE_URL)` — keeps existing `.env` names. `litellm>=1.84` required (security floor; avoid compromised 1.82.7/1.82.8). Set `PYTHONUTF8=1` for local Windows runs.

### Dependencies
- `worker/requirements.txt`: add `google-adk>=2.17,<3`, `litellm>=1.84`; drop direct `openai` (now a LiteLLM/ADK transitive dep).
- Reinstall in `worker/.venv` and rebuild the Docker image (Dockerfile installs requirements into the venv — no Dockerfile change needed beyond optional `ENV PYTHONUTF8=1`).

### Structure (new `worker/worker/adk_workflow.py`, rework `llm.py`/`pipeline.py`)
- `worker/worker/schemas.py` (or keep in `llm.py`): move the Pydantic response models (`ExtractionResponse`, `MatchingResponse`, `EvaluationResponse`, etc.) unchanged — they become the ADK agents' `output_schema`.
- `adk_workflow.py`:
  - `model = LiteLlm(model=f"openrouter/{env.LLM_MODEL}", api_key=env.LLM_API_KEY, api_base=env.LLM_BASE_URL)` (validate exact kwargs against installed ADK; args pass through to LiteLLM).
  - Three LLM nodes: `extraction_agent`, `matching_agent`, `evaluation_agent` (`Agent(name=..., model=model, instruction=<prompt>, output_schema=<Pydantic>, mode="single_turn")`), reusing `prompts.py` texts (keep `PROMPT_VERSION`, bump to `v2` only if prompt text changes).
  - Function nodes (plain Python, reuse existing helpers): input/fan-out of session data; `ground_matches_node` calling `evidence.ground_matches(items, pages, full_text)`; `ground_evaluation_node` calling `evidence.ground_evaluation(...)`; `finalize_node` assembling the exact same payload dict as today (skills with `source:"ai"`, experience, `matches`/`evaluation` docs with generated_at/model/prompt_version, both hashes via updated canonicalization, `resume_text`).
  - `Workflow(name="resume_analysis", edges=[("START", extraction_agent, ... , matching_agent, ground_matches_node, evaluation_agent, ground_evaluation_node, finalize_node)])` — linear graph; data passed via node outputs / per-run session `state` seeded with `resume_text`, `required_skills` (skill pairs), `min_experience_years`, `application_id`, `resume_sha256`, `pages` and consumed via `{key}` instruction placeholders / function nodes.
  - Runner wrapper: run the graph via ADK `Runner` + `InMemorySessionService` for the single application; collect events, take final node output as payload; map any ADK/provider exception into `LLMError` (keep class/name so `main.py`'s `except (ScannedPdfError, LLMError) → persist_failure` and retry/backoff logic stay unchanged).
  - Structured-output contingency: first verify at implementation start (small spike against installed package) that ADK `output_schema` + LiteLlm + OpenRouter (`ling-3.2-flash`) round-trips JSON schema; if the provider/ADK path rejects `response_format`, fall back within the agent setup to JSON-only instruction + Pydantic validation in the following function node (one repair retry), still inside the graph.
- `pipeline.py`: `analyze_resume(application, job, pdf_bytes)` keeps the same signature/return payload; internally extracts PDF text (unchanged `extraction.py`) then runs the ADK workflow instead of 3 `call_llm` calls. `llm.py`: remove the old OpenAI-SDK `call_llm`/fallback/repair machinery; keep only what ADK path needs (or delete + move models to `schemas.py`).
- `main.py`, `persist.py`, `db.py`, `evidence.py`, `extraction.py`: unchanged apart from error import path if `LLMError` moves.

### Files
`worker/requirements.txt`, new `worker/worker/schemas.py`, new `worker/worker/adk_workflow.py`, reworked `worker/worker/pipeline.py` and `worker/worker/llm.py`, `worker/worker/main.py` (import only), `Dockerfile` (optional `ENV PYTHONUTF8=1`).

---

## 4. Links as bulleted list

- `application-detail.component.html` (profile section): replace the inline `@for` anchors with:
  ```html
  <ul class="links-list">
    @for (link of app()?.links ?? []; track link.url) {
      <li><a [href]="link.url" target="_blank" rel="noopener">{{ link.label || link.url }}</a></li>
    }
  </ul>
  ```
  keep the `@else { — }` when empty.
- `application-detail.component.scss`: `.links-list { margin: 2px 0 0; padding-left: 18px; list-style: disc; } .links-list li { line-height: 1.6; white-space: nowrap; }` — each link one bulleted line.

---

## 5. Search box / skill filter 400 fix

- `backend/api/src/applications.ts` (GET `/` handler, ~lines 121–126): replace the broken combined check
  ```ts
  if (typeof skill !== 'string' || typeof q !== 'string') { ... }
  ```
  with independent per-param validation matching the loop pattern used directly above for `job_id`/`review_status`/`processing_state`:
  ```ts
  for (const [name, value] of [['skill', skill], ['q', q]] as const) {
    if (value !== undefined && typeof value !== 'string') {
      res.status(400).json({ error: `Invalid ${name} parameter` });
      return;
    }
  }
  ```

---

## Order of work

1. Quick fixes: #5 search validation, #2 remove provenance line, #4 links list.
2. Staleness: #1a canonical hashes + #1b reasons → run `scripts/backfill_hashes.py` → #1c UI banners/pill.
3. ADK: install deps + spike confirm ADK 2.x graph API/structured output with OpenRouter → implement `adk_workflow.py`/`pipeline.py` changes → local test → Docker rebuild.
4. Update `CONTEXT_MAP.md`, memory; commit. (No push unless asked.)

## Verification

- **API validation (#5):** temp test session (as before) → `GET /api/applications?q=python` → 200; `?skill=python` → 200; `?q=akash&skill=` → 200; duplicate `?q=a&q=b` → 400 `Invalid q parameter`; `npm run typecheck` in `backend/api`.
- **Hash parity (#1a):** recompute both hashes in Python and in Node (`tsx`/built `dist`) from the same DB row → identical; after backfill: untouched processed rows report `matches_stale=false, evaluation_stale=false`; PATCH skills on an app → detail returns `evaluation_stale=true`, `stale_reasons` non-empty, `matches_stale=false`.
- **UI (#1c, #2, #4):** `npm run build` in `frontend`; in browser: profile links show as bulleted one-per-line; no model/prompt line under Evaluation summary; editing skills (add/remove) then Save shows amber **Stale** pill + banner above Evaluation summary; Re-run clears it after processing.
- **ADK worker (#3):**
  - local venv: install requirements, `python -m py_compile`; queue a test application (Re-run on a processed app or upload+Analyze); run `.\.venv\Scripts\python.exe -m worker.main`; logs show graph agents running via OpenRouter; app ends `processed`; matches/evaluation docs populated with verified quotes; staleness false afterwards.
  - failure path: temporarily set bad `LLM_MODEL` → job requeues/fails with readable error; restore model.
  - `docker build -t ergode-resume-screener .` succeeds (new pip deps install in image venv).
- **Regression:** existing 2 processed applications still render detail page; re-run works; candidates list filters (job/status/state) still 200.
