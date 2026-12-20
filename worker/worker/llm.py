"""LLM error type shared by the worker.

All LLM orchestration now lives in worker/adk_workflow.py (Google ADK graph
Workflow + LiteLlm/OpenRouter). This module keeps the LLMError exception so
main.py's failure handling (except (ScannedPdfError, LLMError) ->
persist_failure with retry/backoff) stays unchanged.
"""


class LLMError(Exception):
    """Raised when the ADK workflow or an LLM call cannot be completed."""
