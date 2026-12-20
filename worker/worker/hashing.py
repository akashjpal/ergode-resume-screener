"""Staleness hash contract and canonical JSON helpers (worker side).

HASH CONTRACT (must stay byte-identical to backend/api/src/staleness.ts,
written independently on the Node side — the spec below is authoritative):

- normalizeSkillSet: for each required skill string s, compute
      re.sub(r'\\s+', ' ', s.strip()).lower()
  (strip -> collapse whitespace runs to one space -> lowercase), keep unique
  values only, then sort with default lexicographic ordering. Note: Python
  sorts by Unicode code point and JS Array.prototype.sort() by UTF-16 code
  unit; these agree for all BMP characters, which is what skill strings use.

- matches_inputs_hash = sha256( utf8( json_dumps(
      {'skills': normalized_set,
       'resume_sha256': application.resume_sha256,
       'prompt_version': PROMPT_VERSION,
       'model': LLM_MODEL} ) ) )
  where json_dumps uses sort_keys=True, separators=(',', ':') and
  ensure_ascii=False — exactly the bytes Node's canonicalStringify emits for
  the same object (compact, raw UTF-8, object keys sorted recursively). Key
  order therefore does not matter, including after Postgres JSONB reorders
  the stored skills/experience documents.

- evaluation_inputs_hash = sha256( utf8( json_dumps(
      {'matches_inputs_hash': matches_inputs_hash,
       'skills': skills_doc,          # persisted applications.skills JSONB
       'experience': experience_doc}  # persisted applications.experience JSONB
   ) ) )
  with the same sorting/separators/ensure_ascii flags; null docs become None.

Hashed documents contain only strings, ints, bools and nulls (no floats,
whose JSON formatting differs between JS and Python).
"""

import hashlib
import json
import re
from datetime import datetime, timezone


def normalize_skill(skill):
    """Canonical skill form — MUST stay byte-identical to normalizeSkillSet
    in backend/api/src/staleness.ts (strip -> collapse whitespace -> lower)."""
    return re.sub(r"\s+", " ", skill.strip()).lower()


def utc_now_iso():
    """UTC timestamp in the same style as JS new Date().toISOString()."""
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def canonical_json(obj):
    """Node canonicalStringify counterpart: compact separators, raw UTF-8,
    object keys sorted recursively."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def compute_matches_inputs_hash(required_skills, resume_sha256, model, prompt_version):
    """Normalized required-skill set + inputs -> sha256 hex digest.

    See the HASH CONTRACT in this module's docstring.
    """
    normalized = sorted({normalize_skill(s) for s in required_skills})
    payload = {
        "skills": normalized,
        "resume_sha256": resume_sha256,
        "prompt_version": prompt_version,
        "model": model,
    }
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


def compute_evaluation_inputs_hash(matches_inputs_hash, skills_doc, experience_doc):
    """Persisted docs + matches hash -> sha256 hex digest.

    skills_doc/experience_doc are the persisted JSONB documents (or None
    when absent). See the HASH CONTRACT in this module's docstring.
    """
    payload = {
        "matches_inputs_hash": matches_inputs_hash,
        "skills": skills_doc,
        "experience": experience_doc,
    }
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()
