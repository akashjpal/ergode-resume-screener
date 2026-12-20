/**
 * Shared row/document types for the API.
 *
 * These mirror the tables defined in supabase/migrations/001_tables.sql.
 * Supabase-js is used untyped (rows come back as `any`), so every query
 * result is cast to these interfaces at the boundary.
 */

export interface HrUserRow {
  id: string;
  email: string;
  name: string;
  created_at: string;
}

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  created_at: string;
}

export interface JobRow {
  id: string;
  title: string;
  department: string | null;
  location: string | null;
  description: string | null;
  skills: string[];
  min_experience_years: number | null;
  is_open: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobSummary {
  id: string;
  title: string;
  skills: string[];
  min_experience_years: number | null;
}

export type ProcessingState =
  | 'awaiting_analysis'
  | 'queued'
  | 'processing'
  | 'processed'
  | 'failed';

export type ReviewStatus =
  | 'new'
  | 'in_review'
  | 'shortlisted'
  | 'interview'
  | 'rejected'
  | 'hired';

export interface SkillObject {
  skill_name: string;
  normalized_name: string;
  source: 'ai' | 'hr';
  evidence_quote: string | null;
  evidence_section: string | null;
  evidence_page: number | null;
}

export interface ExperienceItem {
  title: string | null;
  company: string | null;
  start_date: string | null;
  end_date: string | null;
  summary: string | null;
}

export interface MatchItem {
  skill_name: string;
  normalized_name: string;
  status: 'matched' | 'partial' | 'missing';
  candidate_skill_name: string | null;
  evidence_quote: string | null;
  evidence_section: string | null;
  evidence_page: number | null;
  explanation: string | null;
}

export interface MatchesDoc {
  items: MatchItem[];
  generated_at: string;
  model: string;
  prompt_version: string;
}

export interface EvaluationEvidence {
  quote: string;
  section: string | null;
  page: number | null;
}

export interface EvaluationDoc {
  summary: string;
  evidence: EvaluationEvidence[];
  generated_at: string;
  model: string;
  prompt_version: string;
}

export interface ApplicationRow {
  id: string;
  job_id: string;
  resume_path: string;
  resume_filename: string;
  resume_size_bytes: number;
  resume_sha256: string;
  resume_text?: string | null;
  processing_state: ProcessingState;
  processing_error: string | null;
  review_status: ReviewStatus;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  links: Record<string, unknown> | null;
  current_title: string | null;
  total_experience_years: number | null;
  skills: SkillObject[] | null;
  experience: ExperienceItem[] | null;
  matches: MatchesDoc | null;
  evaluation: EvaluationDoc | null;
  hr_edited_fields: string[] | null;
  matches_inputs_hash: string | null;
  evaluation_inputs_hash: string | null;
  analysis_model: string | null;
  analysis_prompt_version: string | null;
  extracted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Derived staleness flags attached to application responses. */
export interface Staleness {
  matches_stale: boolean;
  evaluation_stale: boolean;
  stale_reasons: string[];
}

export type ResumeCounts = Record<ProcessingState, number>;
