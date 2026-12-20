"""Offline worker-logic tests — no LLM, no network, ~1 second.

Run from the repo root:
    worker/.venv/Scripts/python.exe scripts/test_logic.py

Covers the deterministic parts of the pipeline: skill normalization parity,
code-first matching, match-table merging, evidence verification, and the
skip-guard decision logic (with injected hash values).
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

from worker.adk_workflow import compute_code_matches, merge_match_items
from worker.evidence import verify_quote
from worker.hashing import compute_evaluation_inputs_hash, normalize_skill

RESUME = "SKILLS\nPython, FastAPI, PostgreSQL\n\nEXPERIENCE\nBuilt APIs with Python."
PAGES = ["SKILLS\nPython, FastAPI, PostgreSQL", "\nEXPERIENCE\nBuilt APIs with Python."]


def test_normalize_parity():
    # The same rule the backend's normalizeSkill uses (trim/collapse/lower).
    assert normalize_skill("  PostgreSQL   15 ") == "postgresql 15"
    assert normalize_skill("CI/CD") == "ci/cd"
    print("ok  normalize_skill rule")


def test_verify_quote():
    assert verify_quote("Python, FastAPI", RESUME, PAGES)["verified"] is True
    assert verify_quote("Built APIs with Python.", RESUME, PAGES)["page"] == 2
    fake = verify_quote("I invented this sentence", RESUME, PAGES)
    assert fake["verified"] is False
    print("ok  verify_quote (real + fabricated)")


def _pairs(*names):
    return [{"skill_name": n, "normalized_name": normalize_skill(n)} for n in names]


def test_code_matches():
    extracted = [
        {"skill_name": "Python", "normalized_name": "python",
         "evidence_quote": "Python, FastAPI", "evidence_page": 1},
        {"skill_name": "Django", "normalized_name": "django",
         "evidence_quote": "not actually in the resume", "evidence_page": None},
    ]
    code = compute_code_matches(
        _pairs("Python", "Django"), extracted, RESUME, PAGES
    )
    # Python: exact overlap + verifiable quote -> code-matched.
    # Django: overlap but fabricated quote -> must fall through to the AI.
    assert [c["skill_name"] for c in code] == ["Python"], code
    assert code[0]["status"] == "matched"
    assert compute_code_matches(_pairs("Go"), extracted, RESUME, PAGES) == []
    print("ok  compute_code_matches (verified overlap only)")


def test_merge():
    code = [{
        "skill_name": "Python", "normalized_name": "python", "status": "matched",
        "candidate_skill_name": "Python", "evidence_quote": "Python, FastAPI",
        "evidence_section": None, "evidence_page": 1,
        "explanation": "Exact skill-name match, evidence verified in the resume.",
    }]
    ai = [{
        "skill_name": "PostgreSQL", "normalized_name": "postgresql", "status": "missing",
        "candidate_skill_name": None, "evidence_quote": None,
        "evidence_section": None, "evidence_page": None, "explanation": "absent",
    }]
    merged = merge_match_items(_pairs("Python", "PostgreSQL", "Docker"), code, ai)
    assert [m["skill_name"] for m in merged] == ["Python", "PostgreSQL", "Docker"]
    assert [m["status"] for m in merged] == ["matched", "missing", "missing"]
    assert all(m["status"] in ("matched", "missing") for m in merged)
    print("ok  merge_match_items (job order + no partial)")


def test_evaluation_hash_parity():
    h1 = compute_evaluation_inputs_hash("x", [{"a": "b"}], None)
    h2 = compute_evaluation_inputs_hash("x", [{"a": "b"}], None)
    assert h1 == h2
    print("ok  evaluation hash deterministic")


def test_skip_guard_decisions():
    import worker.pipeline as P

    class FakeEnv:
        LLM_MODEL = "test-model"

    saved = (P.env, P.compute_matches_inputs_hash, P.compute_evaluation_inputs_hash)
    P.env = FakeEnv
    calls = {"matches": 0}

    def fake_matches(required, sha, model, pv):
        calls["matches"] += 1
        return "m" if "Python" in required else "other"

    def fake_eval(mh, skills, exp):
        return "e" if skills == [{"skill_name": "Python", "normalized_name": "python"}] else "z"

    P.compute_matches_inputs_hash = fake_matches
    P.compute_evaluation_inputs_hash = fake_eval
    app = {
        "matches_inputs_hash": "m", "evaluation_inputs_hash": "e",
        "resume_sha256": "r",
        "skills": [{"skill_name": "Python", "normalized_name": "python"}],
        "experience": [],
    }
    job = {"skills": ["Python"]}
    assert P.analysis_unchanged(app, job) is True          # identical inputs
    assert P.analysis_unchanged(app, {"skills": ["Go"]}) is False   # job changed
    assert P.analysis_unchanged(dict(app, skills=[]), job) is False  # HR edit
    assert P.analysis_unchanged(dict(app, matches_inputs_hash=None), job) is False  # never analyzed
    assert P.analysis_unchanged({"matches_inputs_hash": None}, job) is False
    P.env, P.compute_matches_inputs_hash, P.compute_evaluation_inputs_hash = saved
    print("ok  analysis_unchanged (skip / job-change / HR-edit / first-run)")


if __name__ == "__main__":
    test_normalize_parity()
    test_verify_quote()
    test_code_matches()
    test_merge()
    test_evaluation_hash_parity()
    test_skip_guard_decisions()
    print("\nALL LOGIC TESTS PASSED")
