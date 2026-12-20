Easy:
- New job creation, should require every field, add * for every field
  Status: Done
  Root cause: The create-job modal only marked and validated Title and dropped blank fields from the payload, while the API schema required department, location, description and min_experience_years — a UI/API contract mismatch; the API also rejected min_experience_years=0 even though the input allowed 0.
  Possible fix: Marked every field with * and validate all of them client-side (non-empty text, whole-number minimum experience >= 0, at least one skill), and aligned the API create schema with the same rules so the UI always sends every field.

- while creating job if I half filled and submit, it gives invalid job title error, this seems wrong
  Status: Done
  Root cause: createJobSchema required department, location, description and min_experience_years, but the frontend omitted empty optional fields from the payload, so zod failed on those missing fields while the hardcoded 400 error wrongly blamed the title.
  Possible fix: Build the 400 error message from the actual zod failing-field messages (e.g. "Invalid job: Department is required; Location is required") instead of the hardcoded title text.

- remove max 30 label from required skills
  Status: Done
  Root cause: The modal label text literally read "Required skills (Enter to add, max 30)"; the 30-skill cap itself is enforced in the UI and API and is unaffected.
  Possible fix: Changed the label to "Required skills * (Enter to add)".

- after job reach processed state then only the status updates to processed from queued state, not reaching to processing state
  Status: In Progress - Ran script (Done)
  Root cause: claim_processing_job set processing_jobs.state='processing' but never updated applications.processing_state, and the worker only writes processed, queued (requeue) or failed on persist, so the dashboard (which reads applications.processing_state) stayed Queued for the whole analysis and jumped straight to Processed.
  Possible fix: Added UPDATE applications SET processing_state='processing' inside claim_processing_job in supabase/migrations/002_rpcs.sql; run the updated function in the Supabase SQL editor to apply it to the live database (code change done, migration pending).

Medium:
- every time AI generation of resume is different, it is not consistent for same resume, how can we fix this
  Status: Done
  Root cause: Two layers made runs differ. In code, the evaluation prompt embedded the whole matches doc including its fresh generated_at timestamp, so the model's input changed on every run; the AI also authored normalized_name itself and "partial" verdicts gave it extra room to drift. At the provider layer, z-ai/glm-5.3-flash at temperature 0 is not deterministic (identical extraction input still produced 50/51/52 skills across runs), which code cannot fully remove; plus re-running identical inputs wasted 3-7 minutes of LLM time to get a new answer for the same question.
  Possible fix: normalized_name is now computed in code with the same normalize_skill used for job skills; exact required-skill matches are resolved in code (identical normalized name plus a quote that verifies against the resume) and the matching AI only judges the remaining skills, whose results are merged back in job order; "partial" is removed (matched/missing only); the evaluation prompt receives only stable fields (no generated_at); and a skip-guard keeps the stored analysis when both staleness hashes match, so same resume + same job + no HR edits = instant, identical result instead of a fresh generation.

- link extraction is not part of edit — add links to the HR edit form
  Status: Done
  Root cause: The edit form only included profile text fields and skills; the API edit schema accepted `links` but typed it as z.record (an object map) instead of an array of {label, url}, so any real links payload would have been rejected with 400, and the UI had no editor for it.
  Possible fix: Fixed the API links schema to an array of {label, url} (nullable, size-capped) and added a Links editor to the edit form — label + URL rows with add/remove; fully emptied rows are dropped; changes mark links as "edited by HR".

- experience calculation is not proper — June 2024 start shows 1yr instead of 2.5yr
  Status: Not Started
  Root cause: total_experience_years is the AI's own estimate from the employment history (prompt rule); model reasoning varies run-to-run and it can compute the span of "June 2024 – Present" incorrectly.
  Possible fix: Deferred — compute it deterministically in code from parsed start/end dates of the extracted experience roles instead of asking the model for a number (keep the AI value as fallback when dates are unparseable).