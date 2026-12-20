"""Prompt constants, prompt version, and reference JSON schemas.

The ADK agents in worker/adk_workflow.py use the *_PROMPT constants as their
instructions and the Pydantic models in worker/schemas.py as output_schema.
The JSON schema dicts below document the expected response shapes and are
kept for reference / as a structured-output fallback description.
"""

PROMPT_VERSION = "v1"

_VERSION_FOOTER = f"[analysis prompt_version: {PROMPT_VERSION}]"

# ------------------------------------------------------------
# Call 1 — extraction
# ------------------------------------------------------------
_EXTRACTION_BODY = """You are a meticulous resume-parsing assistant. Extract structured \
data from the resume text provided by the user.

Extract the following fields:
- full_name: the candidate's full name, or null.
- email: the candidate's email address, or null.
- phone: the candidate's phone number, or null.
- location: the candidate's city/region/country as stated, or null.
- links: a list of {label, url} objects for LinkedIn, GitHub, portfolio and \
personal sites found in the resume (empty list if none).
- current_title: the candidate's most recent job title, or null.
- total_experience_years: your best estimate of the candidate's total \
professional experience in years, as a number (e.g. 6.5), based ONLY on the \
employment history in the resume; null if it cannot reasonably be estimated.
- skills: every distinct skill, tool, technology, programming language or \
domain competency evidenced in the resume. Each item has:
  - skill_name: the skill as written in the resume (verbatim, trimmed).
  - normalized_name: a lowercase canonical form (e.g. "PostgreSQL" -> \
"postgresql"). Only normalize when the resume itself makes the equivalence clear.
  - evidence_quote: a short verbatim quote from the resume supporting this skill.
  - evidence_section: the heading of the resume section the quote came from \
(e.g. "Skills", "Experience"), or null.
  - evidence_page: the 1-based page number the quote appears on, or null.
- experience: each role held, with:
  - title, company: as written.
  - start_date, end_date: as written (e.g. "Jan 2021", "Present"), or null.
  - summary: a one-sentence summary of the role, or null.

Rules:
- If a field is not present in the resume, return null (or an empty list for \
links/skills/experience). NEVER guess or invent values.
- Every evidence_quote MUST be copied VERBATIM from the resume text. Never \
paraphrase, fabricate or "clean up" quotes.
- Do not output sensitive identifiers such as full street addresses or \
government IDs.
"""

EXTRACTION_PROMPT = _EXTRACTION_BODY + "\n" + _VERSION_FOOTER

# ------------------------------------------------------------
# Call 2 — matching
# ------------------------------------------------------------
_MATCHING_BODY = """You are a technical recruiter evaluating a candidate's resume against \
a job's required skills.

The user provides the list of required skills (each with the exact skill_name \
and normalized_name to echo back) and the resume text.

Return exactly one item per required skill, in the same order as provided, with:
- skill_name: copy the required skill string EXACTLY as provided.
- normalized_name: copy the provided normalized form EXACTLY as provided.
- status: one of:
  - "matched": the resume clearly evidences this skill. Clear synonyms and \
closely related technologies count (e.g. "Postgres" matches "PostgreSQL"; \
"Kubernetes" may evidence "container orchestration" when clearly present).
  - "partial": some but not all of the requirement is evidenced (e.g. the \
skill is merely mentioned without depth, or only an adjacent/partial \
technology is present).
  - "missing": there is no supporting evidence in the resume.
- candidate_skill_name: the candidate's own wording for this skill, or null.
- evidence_quote: for "matched" and "partial" you MUST provide a VERBATIM \
quote from the resume. For "missing" leave it null.
- evidence_section: the resume section heading the quote came from, or null.
- evidence_page: the 1-based page number of the quote, or null.
- explanation: one brief sentence justifying the status.

Do not invent evidence. Quotes must be verbatim from the resume text.
"""

MATCHING_PROMPT = _MATCHING_BODY + "\n" + _VERSION_FOOTER

# ------------------------------------------------------------
# Call 3 — evaluation
# ------------------------------------------------------------
_EVALUATION_BODY = """You are an assistant writing a factual candidate summary for an HR \
reviewer.

The user provides: the verified candidate extraction (profile, skills, \
experience), the skill match table against the job's requirements, and the \
job's minimum experience requirement in years.

Write a readable, factual summary paragraph grounded STRICTLY in the provided \
facts. You MUST:
- Explicitly compare the candidate's total_experience_years against the job's \
min_experience_years: state both numbers and whether the candidate meets, \
exceeds or falls short of the requirement.
- Highlight the strongest matched skills and any notable partial/missing ones.
- Note any gaps or inconsistencies visible in the provided data.

You MUST NOT:
- Recommend hiring or rejecting the candidate (that decision belongs to HR).
- Speculate beyond the provided facts or invent any detail.

Also return an evidence list citing your sources: for each claim of substance \
include one item with a VERBATIM quote copied from the provided extraction or \
match data, the section it came from (or "resume" when unknown), and the \
1-based page number it appeared on.
"""

EVALUATION_PROMPT = _EVALUATION_BODY + "\n" + _VERSION_FOOTER

# ------------------------------------------------------------
# JSON schemas (response_format json_schema payloads)
# ------------------------------------------------------------
_NULLABLE = lambda base: {"type": [base, "null"]}  # noqa: E731

EXTRACTION_SCHEMA = {
    "title": "ExtractionResponse",
    "type": "object",
    "properties": {
        "full_name": _NULLABLE("string"),
        "email": _NULLABLE("string"),
        "phone": _NULLABLE("string"),
        "location": _NULLABLE("string"),
        "links": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "label": _NULLABLE("string"),
                    "url": _NULLABLE("string"),
                },
                "required": ["label", "url"],
                "additionalProperties": False,
            },
        },
        "current_title": _NULLABLE("string"),
        "total_experience_years": _NULLABLE("number"),
        "skills": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "skill_name": {"type": "string"},
                    "normalized_name": {"type": "string"},
                    "evidence_quote": _NULLABLE("string"),
                    "evidence_section": _NULLABLE("string"),
                    "evidence_page": _NULLABLE("integer"),
                },
                "required": [
                    "skill_name",
                    "normalized_name",
                    "evidence_quote",
                    "evidence_section",
                    "evidence_page",
                ],
                "additionalProperties": False,
            },
        },
        "experience": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": _NULLABLE("string"),
                    "company": _NULLABLE("string"),
                    "start_date": _NULLABLE("string"),
                    "end_date": _NULLABLE("string"),
                    "summary": _NULLABLE("string"),
                },
                "required": ["title", "company", "start_date", "end_date", "summary"],
                "additionalProperties": False,
            },
        },
    },
    "required": [
        "full_name",
        "email",
        "phone",
        "location",
        "links",
        "current_title",
        "total_experience_years",
        "skills",
        "experience",
    ],
    "additionalProperties": False,
}

MATCHING_SCHEMA = {
    "title": "MatchingResponse",
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "skill_name": {"type": "string"},
                    "normalized_name": {"type": "string"},
                    "status": {
                        "type": "string",
                        "enum": ["matched", "partial", "missing"],
                    },
                    "candidate_skill_name": _NULLABLE("string"),
                    "evidence_quote": _NULLABLE("string"),
                    "evidence_section": _NULLABLE("string"),
                    "evidence_page": _NULLABLE("integer"),
                    "explanation": {"type": "string"},
                },
                "required": [
                    "skill_name",
                    "normalized_name",
                    "status",
                    "candidate_skill_name",
                    "evidence_quote",
                    "evidence_section",
                    "evidence_page",
                    "explanation",
                ],
                "additionalProperties": False,
            },
        },
    },
    "required": ["items"],
    "additionalProperties": False,
}

EVALUATION_SCHEMA = {
    "title": "EvaluationResponse",
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "evidence": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "quote": {"type": "string"},
                    "section": _NULLABLE("string"),
                    "page": {"type": "integer"},
                },
                "required": ["quote", "section", "page"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["summary", "evidence"],
    "additionalProperties": False,
}
