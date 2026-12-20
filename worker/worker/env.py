"""Environment configuration for the worker.

Loads worker/.env (searched upward from the CWD, plus the package's own
directory) and exposes the required settings as module attributes:

    env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, env.LLM_API_KEY,
    env.LLM_MODEL, env.LLM_BASE_URL

Importing this module fails fast, listing ALL missing variables at once.
"""

import os
from pathlib import Path

try:
    from dotenv import load_dotenv
except ImportError:  # pragma: no cover - python-dotenv is in requirements.txt
    load_dotenv = None

REQUIRED_VARS = (
    "SUPABASE_URL",
    "SUPABASE_SECRET_KEY",
    "LLM_API_KEY",
    "LLM_MODEL",
)

DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1"


def _dotenv_candidates():
    """Candidate paths for worker/.env, most specific first."""
    candidates = []

    # The package root (worker/), regardless of CWD.
    package_root = Path(__file__).resolve().parent.parent  # .../worker
    candidates.append(package_root / ".env")

    # Search upward from the CWD for a worker/.env, then a bare .env.
    cwd = Path.cwd().resolve()
    for directory in [cwd, *cwd.parents]:
        candidates.append(directory / "worker" / ".env")
        candidates.append(directory / ".env")

    return candidates


def _load_dotenv_file():
    path = _dotenv_candidates()
    for candidate in path:
        if candidate.is_file():
            if load_dotenv is not None:
                load_dotenv(candidate)
            return candidate
    return None


DOTENV_PATH = _load_dotenv_file()

_missing = [name for name in REQUIRED_VARS if not os.environ.get(name)]
if _missing:
    location = (
        f" (looked for .env at: {DOTENV_PATH})" if DOTENV_PATH else " (no .env file was found)"
    )
    raise RuntimeError(
        "Missing required environment variables for the worker: "
        + ", ".join(_missing)
        + location
    )

SUPABASE_URL = os.environ["SUPABASE_URL"]
SUPABASE_SECRET_KEY = os.environ["SUPABASE_SECRET_KEY"]
LLM_API_KEY = os.environ["LLM_API_KEY"]
LLM_MODEL = os.environ["LLM_MODEL"]
LLM_BASE_URL = os.environ.get("LLM_BASE_URL") or DEFAULT_LLM_BASE_URL
