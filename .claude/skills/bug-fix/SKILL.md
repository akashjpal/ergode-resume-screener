---
name: bug-fix
description: Root-cause-first bug fixing for this project. Use whenever the user reports a bug, error, crash, wrong/stale data, broken behavior, "not working", or asks to debug, find the root cause, or fix something. Reproduce first, locate the real root cause, present possible fixes with a recommendation, WAIT for the user's confirmation, then apply and verify. Never edit a fix before the user confirms.
---

# Bug-fix workflow (root cause first)

When the user reports a bug, follow these phases **in order**. The hard rule:
**no fix is applied until the user confirms one of the proposed fixes.** The
deliverable of the first pass is a root-cause analysis (RCA) the user can
understand without reading the code — which files are involved, what the main
cause is, how the fix works, and whether it is the right fix for this project.

## Phase 1 — Reproduce and observe

Never reason from the user's description alone. Get the real symptom:

- **API bugs**: reproduce with `curl` against `http://localhost:3000/api/...`.
  Auth needs a session cookie: create a *temporary* session row directly in
  Supabase (sha256 of a random token in `sessions` for an existing `hr_users`
  id, ~15 min expiry), send it as `-H "Cookie: session=<token>"`, and DELETE
  the session row when done. Never print the secret key or token hash.
- **Worker bugs**: tail the worker log, or run a *direct* call
  (`analyze_resume` on an existing row via a throwaway script) instead of
  waiting for the queue.
- **Frontend bugs**: check the browser console/network tab the user pasted,
  or run `npm run build` in `frontend/` to surface compile errors.
- **DB bugs**: query rows directly with supabase-py from the worker venv
  (`worker/.venv/Scripts/python.exe`, `sys.path.insert(0, 'worker')`).

Keep a short evidence log (command → observed output). Every claim in the RCA
must trace to a line of evidence.

## Phase 2 — Find the root cause

Trace the data flow end to end using `CONTEXT_MAP.md` as the map (which
component owns what). A good root-cause statement answers:

- **Symptom** — what the user sees (the error text, the wrong row, the
  invisible element).
- **Proximate cause** — the line that misbehaves (`file:line`).
- **Root cause** — *why* that line is wrong: the earliest defect that explains
  ALL of the symptom. Classify it: logic bug, contract mismatch (TS↔Python
  hash format, JSONB key reordering, supabase-js serialization), environment
  (missing env/proxy/cache), race/lifecycle, or data-dependent.
- **Files touched for the fix** — each with one line on what changes there
  and whether it is production code, config, docs, or a one-off script.
- **Files examined and ruled out** — so the user sees the search was real.

Reject "fixes" that paper over a symptom (e.g. re-ordering data to dodge a
hash bug instead of canonicalizing the hash).

## Phase 3 — Present the RCA and possible fixes

Write the report in chat (plain language, ~200–400 words + the table below).
Offer **2–3 candidate fixes** when real alternatives exist; for each:

| Fix | What it changes | Trade-off | Fits the project? |
|---|---|---|---|

Name exactly one **Recommended** fix and say why it fits *this* project
(architecture contracts, minimal blast radius, no new deps unless needed,
keeps the hash contract / API envelope / worker state machine intact).
End the report with the question: "Apply the recommended fix?"

If the analysis is long or will be referenced later, offer to save it as
`docs/rca/YYYY-MM-DD-<slug>.md` (one file, like plan docs). Don't save unless
the user wants it.

## Phase 4 — Confirmation gate (hard stop)

Do not edit any file until the user picks a fix. "Looks right", "go ahead",
or naming a specific option all count. If the user says "just fix it" in the
original report, skip Phase 3's menu but still state the RCA in one short
paragraph before editing.

## Phase 5 — Apply the fix

Project conventions that must survive any fix:

- **Hash contract is cross-language and byte-identical**: any change to
  `backend/api/src/staleness.ts` hashing must be mirrored in
  `worker/worker/hashing.py` (and vice versa). Hashes are canonical JSON:
  compact separators, raw UTF-8, **object keys sorted recursively**.
- **Secrets**: never commit/print `.env` values, secret keys, tokens, or full
  DB rows with credentials. `.env` is gitignored and docker-ignored.
- **DB writes**: read freely with the service key; *mutating* rows (fix data,
  backfill, reset queue state) only when confirmed, snapshot the affected rows
  first, and restore/keep them consistent.
- **No `git push`** unless the user asks. Commit only when asked (or when a
  plan/goal explicitly includes it).
- **Windows**: PowerShell file reads/patches need `-Encoding utf8`; worker
  runs want `PYTHONUTF8=1`. Use the dedicated Read/Edit/Write tools, not
  shell text patching.
- Keep the API's JSON error envelope (`{ "error": "..." }`) and the worker's
  `LLMError` → `persist_failure` mapping intact.

Make the smallest diff that removes the root cause. No drive-by refactors.

## Phase 6 — Verify and close

1. **Reproduce the original symptom and show it is gone** with the same
   command that exposed it in Phase 1 (paste the new output).
2. **Regression checks on the neighbors**: the nearest existing behavior
   still works (e.g. other query params still 200/400 correctly, other
   sections of the page still render, the other worker paths still run).
3. **Compile/type checks**: `npm run typecheck` in `backend/api`,
   `npm run build` in `frontend`, `python -m py_compile worker/*.py` — run
   the ones the touched code belongs to.
4. **Clean up**: delete throwaway scripts/sessions/temp files created during
   diagnosis.
5. If the fix changes documented behavior, update `CONTEXT_MAP.md`.
6. Report: what changed (files), what was verified (with outputs), what was
   *not* verified. Offer to commit.

## Diagnostic cheatsheet (verified in this repo)

```bash
# API typecheck / frontend build
cd backend/api && npm run typecheck
cd frontend && npm run build

# Worker compile check (from repo root, worker venv)
worker/.venv/Scripts/python.exe -m py_compile worker/*.py

# Direct DB probe (from repo root) — READ-ONLY habit
worker/.venv/Scripts/python.exe -c "
import sys; sys.path.insert(0, 'worker')
from worker.db import client
row = client().table('applications').select('id, processing_state').limit(3).execute().data
print(row)"

# One-off DB/queue data fixes that touch Supabase RPCs
worker/.venv/Scripts/python.exe -c "
import sys; sys.path.insert(0, 'worker')
from worker.db import client
print(client().rpc('enqueue_application', {'p_application_id': '<uuid>'}).execute().data)"
```

Known project gotchas that have caused bugs here (check these first):
- **supabase-js serialization**: `.contains('skills', [<objects>])` becomes
  invalid Postgres array syntax (`cs.{...}`) — pass `JSON.stringify(...)`.
- **Postgres JSONB reorders object keys** — never hash JSON relying on stored
  key order; canonicalize with sorted keys on both sides.
- **HTTP caching**: API sets `Cache-Control: no-store` on `/api`; if data
  looks stale in the browser, suspect cache before suspecting the query.
- **Two-table progress**: UI state lives on `applications`, queue bookkeeping
  on `processing_jobs`; a manual DB edit to one table will not move the other.
- **Worker storage keys** are used verbatim (`resumes/{id}.pdf`) — do not
  strip the bucket prefix.
