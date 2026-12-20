/** API data shapes — mirror backend/api/src/types.ts and the DB schema. */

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

export const REVIEW_STATUSES: ReviewStatus[] = [
  'new',
  'in_review',
  'shortlisted',
  'interview',
  'rejected',
  'hired',
];

export const PROCESSING_STATES: ProcessingState[] = [
  'awaiting_analysis',
  'queued',
  'processing',
  'processed',
  'failed',
];

export interface ResumeCounts {
  awaiting_analysis: number;
  queued: number;
  processing: number;
  processed: number;
  failed: number;
}

export interface Job {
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

export interface JobWithCounts extends Job {
  resume_counts: ResumeCounts;
}

export interface JobPayload {
  title: string;
  department?: string;
  location?: string;
  description?: string;
  min_experience_years?: number;
  skills: string[];
}

export interface LinkItem {
  label: string;
  url: string;
}

export interface Skill {
  skill_name: string;
  normalized_name: string;
  source: 'ai' | 'hr';
  evidence_quote: string | null;
  evidence_section: string | null;
  evidence_page: number | null;
}

export interface ExperienceRole {
  title: string;
  company: string;
  start_date: string;
  end_date: string;
  summary: string;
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

export interface EvidenceItem {
  quote: string;
  section: string | null;
  page: number | null;
}

export interface EvaluationDoc {
  summary: string;
  evidence: EvidenceItem[];
  generated_at: string;
  model: string;
  prompt_version: string;
}

export interface ApplicationRow {
  id: string;
  job_id: string;
  resume_filename: string;
  resume_size_bytes: number;
  processing_state: ProcessingState;
  processing_error: string | null;
  review_status: ReviewStatus;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  links: LinkItem[] | null;
  current_title: string | null;
  total_experience_years: number | null;
  skills: Skill[] | null;
  experience: ExperienceRole[] | null;
  matches: MatchesDoc | null;
  evaluation: EvaluationDoc | null;
  hr_edited_fields: string[];
  analysis_model: string | null;
  analysis_prompt_version: string | null;
  extracted_at: string | null;
  created_at: string;
  updated_at: string;
  /** Derived by the API on read */
  matches_stale?: boolean;
  evaluation_stale?: boolean;
  stale_reasons?: string[];
  /** Embedded by the API on detail responses */
  job?: { id: string; title: string; skills: string[]; min_experience_years: number | null };
}

export interface HrUser {
  id: string;
  name: string;
  email: string;
}

export interface ApplicationQuery {
  job_id?: string;
  skill?: string;
  review_status?: string;
  processing_state?: string;
  q?: string;
}
