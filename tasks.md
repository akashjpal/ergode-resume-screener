# Tasks — Worker consistency, speed, and simplification

Goal: same resume + same job = same result, faster runs, a simpler worker —
without removing Google ADK or any reliability layer. Root causes from the
RCA (2026-12-20): `generated_at` inside the evaluation prompt, provider
nondeterminism at temperature 0, resume text sent twice, double retry layer,
no stuck-job recovery.

Legend: [ ] todo · [x] done. One commit at the end, after verification.

## Phase 1 — Determinism (fixes the Medium bug)

- [x] **T1. Code-computed `normalized_name` (step 1)** — DONE
  Files: `worker/worker/prompts.py`, `worker/worker/schemas.py`, `worker/worker/adk_workflow.py`
  - Remove `normalized_name` from `EXTRACTION_PROMPT` + `EXTRACTION_SCHEMA` and from `SkillExtraction`.
  - In the extraction prep node, set `normalized_name = normalize_skill(skill_name)` for each
    extracted skill (same function as job-side `pipeline.py:47`; identical to backend
    `normalizeSkill` in `staleness.ts:48`).
  - No TS change: field stays in the stored docs; hash code unchanged both sides.

- [x] **T2. Code-first matching (step 2)** — DONE (`compute_code_matches` + `merge_match_items` in `adk_workflow.py`; unit-tested offline)
  Files: `worker/worker/adk_workflow.py`, `worker/worker/prompts.py`
  - In matching prep: compute exact `normalized_name` overlap between job skill pairs and
    extracted skills in code → those become `matched` verdicts without any LLM call.
  - Send only non-overlapping required skills to the matching agent; merge code + AI results
    into one match table (required-skill order preserved).

- [x] **T3. Drop `partial` status** — DONE
  Files: `worker/worker/schemas.py`, `worker/worker/prompts.py`, `worker/worker/evidence.py`
  - `MatchItem.status` → `Literal["matched", "missing"]`; prompt updated accordingly
    (non-overlapping skills are either evidenced or not); grounding downgrades unverifiable
    `matched` to `missing` as today.

- [x] **T4. Strip `generated_at` from the evaluation prompt** — DONE (`stable_matches` in `evaluation_prep_node`)
  File: `worker/worker/adk_workflow.py` (`evaluation_prep_node`)
  - Feed the evaluation agent only stable fields (`items`, `model`, `prompt_version`);
    `generated_at` stays in the persisted doc, just never enters the prompt.

- [x] **T5. Skip-guard on unchanged inputs** — DONE (`analysis_unchanged` in `pipeline.py`, checked in `main.py` before the graph; guard needs BOTH hashes equal, so HR-edited skills/experience still force a re-run). Note: `force` flag deferred with Phase 2 — every re-run of unchanged inputs now keeps existing results and completes in ~1s.
  Files: `worker/worker/pipeline.py` (or `main.py`), `worker/worker/db.py`
  - Before the graph runs: compute `matches_inputs_hash`; if equal to the stored one and not
    forced → keep existing results, mark processed, done in ~1s (no LLM calls).
  - A `force` flag bypasses the guard (see T7).

## Phase 2 — Simplicity + reliability (Skip Phase 2)

- [ ] **T6. Remove the double retry layer — one retry story**
  Files: `worker/worker/adk_workflow.py`, `worker/worker/persist.py`
  - Drop ADK's inner `RetryConfig` (transient model/HTTP errors during one attempt are
    rare, and re-raising them lets `persist_failure` handle the retry).
  - The queue stays the single retry authority: attempts + backoff via `persist_failure`
    (retryable error → requeue with backoff; max attempts → terminal failure).

- [ ] **T7. Stuck-job recovery (DB)**
  File: `supabase/migrations/002_rpcs.sql` → paste updated function in Supabase SQL editor
  - `claim_processing_job` also requeues jobs stuck in `processing` with `locked_at`
    older than 15 min (stale lock): state → `queued`, lock cleared, `run_after = now()`,
    application state → `queued`.
  - Manual step like bug #4: run the SQL in the Supabase SQL editor, then verify.

- [ ] **T8. `force` flag on re-run (backend)**
  Files: `backend/api/src/applications.ts`, `backend/api/src/jobs.ts` (re-run endpoint),
         queue bookkeeping as needed
  - The Re-run endpoint accepts `force: true`; worker skips the T5 guard when set.
  - UI keeps working unchanged (default re-run is not forced? — decide: Re-run button
    sends force=true, since the point of re-run is a fresh analysis).

## Phase 3 — UI + docs

- [x] **T9. Frontend: two match statuses** — DONE (models.ts union, detail component computed + template Partial column removed, scss rule removed; `npm run build` passed)
  Files: `frontend/src/app/shared/status-badge.component.*`, application detail template/scss
  - Remove `partial` styling/handling; match table renders matched/missing only.

- [x] **T10. Docs** — DONE
  Files: `CONTEXT_MAP.md`, `bugs.md`
  - Worker flow in CONTEXT_MAP: code-first matching, code-computed `normalized_name`, no partial (Matched/Missing), skip-guard, stable-fields-only evaluation prompt.
  - `bugs.md` Medium bug → Status: Done with Root cause / Possible fix paragraphs.
  - `architecture.md` left as the original design record (same convention as the ADK change).
  - Easy #4 stays In Progress (its SQL is Phase 2 T7, skipped this round).

## Verification

1. [x] `worker/.venv/Scripts/python.exe -m py_compile worker/*.py` — OK
2. [x] `cd frontend && npm run build` — OK (backend untouched this round)
3. [x] Live pipeline run on real data (`Akash_Pal_Resume_Fixed.pdf`, no persist):
   T1 all 49 skill `normalized_name`s consistent with code recomputation ·
   T2 3 of 4 required skills matched in code, merged table in job order ·
   T3 only `matched`/`missing` present · T4 matches doc keeps `generated_at` for storage
   while the evaluation prompt excludes it · skip-guard live: unchanged → skip,
   job-skill change → re-run, HR skills edit → re-run.
4. [ ] Stuck-job recovery — Phase 2 (T7), skipped this round.
5. [ ] Regression — skills filter and stale flags untouched (no TS change); scanned-PDF
   path unchanged (`extraction.py` not touched). Pending the user's next worker run in
   the live queue.
