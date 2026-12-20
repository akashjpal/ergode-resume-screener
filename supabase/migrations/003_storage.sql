-- ============================================================
-- 003_storage.sql — Phase P1, Step 1.3
-- Private storage bucket for resume PDFs.
--
-- No storage policies on purpose: the bucket is private and only the
-- server-side SDKs (Node API upload/delete/stream, Python worker
-- download) touch it using the service_role secret key, which bypasses
-- RLS. With no policies, anon/authenticated access is denied.
-- ============================================================

INSERT INTO storage.buckets (id, name, public)
VALUES ('resumes', 'resumes', false)
ON CONFLICT (id) DO NOTHING;
