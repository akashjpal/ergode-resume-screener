"""LLM client over the OpenAI SDK (OpenRouter-compatible base URL).

call_llm(messages, response_schema, pydantic_model) -> dict:

1. Tries chat.completions.create with response_format json_schema (strict).
2. If the provider rejects response_format/json_schema, re-issues WITHOUT it,
   appending plain-JSON instructions to the system message.
3. Validates the parsed JSON against the pydantic model; on failure performs
   ONE bounded repair retry (error sent back to the model), then LLMError.
4. Transient failures (timeouts, 429, 5xx) retry with exponential backoff
   (2s / 8s), up to MAX_ATTEMPTS attempts in total, then raise LLMError.
"""

import json
import logging
import re
import time

from typing import Literal, Optional

from pydantic import BaseModel, ValidationError

from worker import env

log = logging.getLogger(__name__)


class LLMError(Exception):
    """Raised when the LLM call or its JSON output cannot be recovered."""


MAX_ATTEMPTS = 3
# Backoff schedule after transient failures. With 3 attempts total the sleeps
# actually taken are BACKOFF_SECONDS[0] and BACKOFF_SECONDS[1]; the final
# failure raises immediately.
BACKOFF_SECONDS = (2.0, 8.0, 30.0)
TIMEOUT_SECONDS = 120

# Substrings (lower-cased) whose presence in an API error message means the
# provider does not support response_format / json_schema.
_RESPONSE_FORMAT_MARKERS = ("response_format", "json_schema")

_client = None


def _get_client():
    global _client
    if _client is None:
        from openai import OpenAI

        _client = OpenAI(
            base_url=env.LLM_BASE_URL,
            api_key=env.LLM_API_KEY,
            timeout=TIMEOUT_SECONDS,
            max_retries=0,  # retries handled here so backoff stays explicit
        )
    return _client


class _UnsupportedResponseFormat(Exception):
    """Internal: the provider rejected response_format / json_schema."""


class _InvalidJSON(Exception):
    """Internal: the model's output was not parseable JSON."""


def _is_unsupported_response_format(exc):
    text = str(exc).lower()
    return any(marker in text for marker in _RESPONSE_FORMAT_MARKERS)


def _is_transient(exc):
    try:
        from openai import (
            APIConnectionError,
            APITimeoutError,
            InternalServerError,
            RateLimitError,
        )

        if isinstance(exc, (APITimeoutError, APIConnectionError, RateLimitError, InternalServerError)):
            return True
    except ImportError:  # pragma: no cover
        pass
    text = str(exc).lower()
    markers = (
        "timeout", "timed out", "rate limit", "rate_limit", "overloaded",
        " 429", " 500", " 502", " 503", " 504",
    )
    return any(marker in text for marker in markers)


def _schema_name(response_schema):
    title = response_schema.get("title") if isinstance(response_schema, dict) else None
    name = re.sub(r"[^A-Za-z0-9_-]+", "_", str(title or "response")).strip("_")
    return name or "response"


def _complete(messages, response_schema, use_json_schema):
    """One chat.completions call; returns the raw content string."""
    kwargs = {
        "model": env.LLM_MODEL,
        "messages": messages,
        "temperature": 0,
    }
    if use_json_schema:
        kwargs["response_format"] = {
            "type": "json_schema",
            "json_schema": {
                "name": _schema_name(response_schema),
                "schema": response_schema,
                "strict": True,
            },
        }
    try:
        response = _get_client().chat.completions.create(**kwargs)
    except Exception as exc:
        if use_json_schema and _is_unsupported_response_format(exc):
            raise _UnsupportedResponseFormat(str(exc)) from exc
        raise
    choice = response.choices[0]
    content = getattr(choice.message, "content", None)
    if not content or not content.strip():
        raise _InvalidJSON("LLM returned empty content.")
    return content


def _with_plain_json_instructions(messages, response_schema):
    """Append 'return ONLY valid JSON matching this schema' to the system message."""
    instruction = (
        "IMPORTANT: structured response_format is not supported by this API. "
        "You MUST return ONLY valid JSON conforming to the JSON Schema below — "
        "no prose, no markdown fences.\n"
        + json.dumps(response_schema, ensure_ascii=False)
    )
    msgs = list(messages)
    if msgs and msgs[0].get("role") == "system":
        first = dict(msgs[0])
        first["content"] = str(first.get("content", "")) + "\n\n" + instruction
        msgs[0] = first
    else:
        msgs.insert(0, {"role": "system", "content": instruction})
    return msgs


def _extract_json(content):
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[A-Za-z]*\s*", "", text)
        text = re.sub(r"\s*```\s*$", "", text).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    # Last resort: the first balanced-looking {...} / [...] block.
    match = re.search(r"[\[{].*[\]}]", text, re.DOTALL)
    if match:
        try:
            return json.loads(match.group(0))
        except json.JSONDecodeError:
            pass
    raise _InvalidJSON("output was not parseable JSON")


def _validate(data, pydantic_model):
    return pydantic_model.model_validate(data).model_dump(mode="json")


def _repair_and_validate(messages, raw_content, error, response_schema,
                         pydantic_model, use_json_schema):
    """ONE bounded repair retry: show the model its output + the validation
    error and ask for corrected JSON. Any further failure raises LLMError."""
    repair_messages = list(messages) + [
        {"role": "assistant", "content": raw_content},
        {
            "role": "user",
            "content": (
                "Your previous response failed validation with this error:\n"
                f"{error}\n\n"
                "Return ONLY the corrected response as valid JSON matching the "
                "schema. No prose, no markdown fences."
            ),
        },
    ]
    try:
        content = _complete(repair_messages, response_schema, use_json_schema)
    except _UnsupportedResponseFormat:
        content = _complete(repair_messages, response_schema, False)
    except Exception as exc:
        raise LLMError(f"Repair retry LLM call failed: {exc}") from exc
    try:
        data = _extract_json(content)
    except _InvalidJSON as exc:
        raise LLMError(f"Repair retry still returned invalid JSON: {exc}") from exc
    try:
        return _validate(data, pydantic_model)
    except ValidationError as exc:
        raise LLMError(f"Repair retry still failed validation: {exc}") from exc


def call_llm(messages, response_schema, pydantic_model):
    """Run one analysis call and return the validated response as a dict."""
    msgs = list(messages)
    use_json_schema = True
    attempt = 0
    last_error = None

    while attempt < MAX_ATTEMPTS:
        try:
            content = _complete(msgs, response_schema, use_json_schema)
        except _UnsupportedResponseFormat:
            if not use_json_schema:
                raise LLMError(
                    "Provider rejected response_format even in fallback mode."
                ) from None
            log.info(
                "response_format/json_schema unsupported by provider; "
                "falling back to plain-JSON instructions."
            )
            use_json_schema = False
            msgs = _with_plain_json_instructions(list(messages), response_schema)
            continue  # the fallback re-issue does not consume a retry attempt
        except Exception as exc:
            last_error = exc
            attempt += 1
            if attempt < MAX_ATTEMPTS and _is_transient(exc):
                wait = BACKOFF_SECONDS[min(attempt - 1, len(BACKOFF_SECONDS) - 1)]
                log.warning(
                    "Transient LLM error (attempt %d/%d): %s — retrying in %.0fs",
                    attempt, MAX_ATTEMPTS, exc, wait,
                )
                time.sleep(wait)
                continue
            raise LLMError(
                f"LLM API call failed after {attempt} attempt(s): {exc}"
            ) from exc

        # Validate the output; ONE bounded repair retry on bad JSON/validation.
        try:
            data = _extract_json(content)
        except _InvalidJSON as exc:
            return _repair_and_validate(
                msgs, content, str(exc), response_schema, pydantic_model,
                use_json_schema,
            )
        try:
            return _validate(data, pydantic_model)
        except ValidationError as exc:
            return _repair_and_validate(
                msgs, content, str(exc), response_schema, pydantic_model,
                use_json_schema,
            )

    raise LLMError(
        f"LLM API call failed after {MAX_ATTEMPTS} attempt(s): {last_error}"
    )


# ------------------------------------------------------------
# Pydantic models matching the JSONB document shapes
# ------------------------------------------------------------

class LinkItem(BaseModel):
    label: Optional[str] = None
    url: Optional[str] = None


class SkillExtraction(BaseModel):
    skill_name: str
    normalized_name: str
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
    status: Literal["matched", "partial", "missing"]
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
