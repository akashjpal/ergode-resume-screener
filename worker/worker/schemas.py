"""Pydantic response models for the three ADK LLM agents.

These models serve two purposes:
- `output_schema` for each ADK Agent (structured JSON output), and
- validation / normalization of the model's output before downstream nodes.

Shapes match the JSONB documents persisted on applications (skills,
experience, matches, evaluation).
"""

from typing import Literal, Optional

from pydantic import BaseModel


class LinkItem(BaseModel):
    label: Optional[str] = None
    url: Optional[str] = None


class SkillExtraction(BaseModel):
    # normalized_name is NOT taken from the AI: it is computed in code with
    # worker.hashing.normalize_skill after validation (deterministic, and the
    # same rule the job side and the hash contract use).
    skill_name: str
    evidence_quote: Optional[str] = None
    evidence_section: Optional[str] = None
    evidence_page: Optional[int] = None


class ExperienceRole(BaseModel):
    title: Optional[str] = None
    company: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    summary: Optional[str] = None


class ExtractionResponse(BaseModel):
    full_name: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None
    location: Optional[str] = None
    links: list[LinkItem] = []
    current_title: Optional[str] = None
    total_experience_years: Optional[float] = None
    skills: list[SkillExtraction] = []
    experience: list[ExperienceRole] = []


class MatchItem(BaseModel):
    skill_name: str
    normalized_name: str
    status: Literal["matched", "missing"]
    candidate_skill_name: Optional[str] = None
    evidence_quote: Optional[str] = None
    evidence_section: Optional[str] = None
    evidence_page: Optional[int] = None
    explanation: str


class MatchingResponse(BaseModel):
    items: list[MatchItem] = []


class EvidenceItem(BaseModel):
    quote: str
    section: Optional[str] = None
    page: int


class EvaluationResponse(BaseModel):
    summary: str
    evidence: list[EvidenceItem] = []


PYDANTIC_MODELS = {
    "extraction": ExtractionResponse,
    "matching": MatchingResponse,
    "evaluation": EvaluationResponse,
}
