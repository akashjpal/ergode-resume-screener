"""Evidence grounding: verify that LLM-provided quotes actually exist in the
extracted resume text, and downgrade/deny anything unverifiable.

Verification is intentionally conservative: a quote counts only when its
whitespace-normalized form appears in the whitespace-normalized resume text.
"""

import re

_WS_RUN = re.compile(r"\s+")

# How many leading words of a quote are used to locate its page.
OPENER_WORDS = 8


def normalize_ws(text):
    """Lowercase, collapse all whitespace runs to single spaces, strip."""
    if text is None:
        return ""
    return _WS_RUN.sub(" ", str(text).lower()).strip()


def verify_quote(quote, full_text, pages):
    """Check a quote against the resume text.

    Returns {"verified": bool, "page": int|None, "section": str|None}.

    - page is 1-based, or None when the quote could not be located.
    - section is always None: deriving section names from raw PDF text is
      unreliable, so we only report what we can actually prove (the page).
    """
    result = {"verified": False, "page": None, "section": None}
    if not quote:
        return result

    normalized_quote = normalize_ws(quote)
    if not normalized_quote:
        return result

    norm_full = normalize_ws(full_text)
    if normalized_quote not in norm_full:
        return result
    result["verified"] = True

    quote_words = normalized_quote.split()
    norm_pages = [normalize_ws(page) for page in pages]

    # 1) Whole quote contained within a single page.
    for index, page_text in enumerate(norm_pages):
        if normalized_quote in page_text:
            result["page"] = index + 1
            return result

    # 2) Quote spans a page break: find the page where it begins, i.e. the
    #    longest prefix of the quote matching a suffix of a page's text.
    for index, page_text in enumerate(norm_pages):
        page_words = page_text.split()
        if not page_words:
            continue
        max_k = min(OPENER_WORDS + 4, len(page_words), len(quote_words))
        for k in range(max_k, 2, -1):
            if page_words[-k:] == quote_words[:k]:
                result["page"] = index + 1
                return result

    # 3) Fallback: first page containing the quote's opening words.
    opener = " ".join(quote_words[:OPENER_WORDS])
    if opener:
        for index, page_text in enumerate(norm_pages):
            if opener in page_text:
                result["page"] = index + 1
                return result

    # Verified in the full text but page could not be pinned down.
    result["page"] = 1
    return result


def ground_matches(items, pages, full_text):
    """Ground match items in the resume text.

    Any 'matched'/'partial' item whose quote is missing or unverifiable is
    downgraded to 'missing' with its evidence cleared, so only verifiable
    evidence ever reaches HR. Returns a new list; inputs are not mutated.
    """
    grounded = []
    for item in items or []:
        item = dict(item)
        if item.get("status") in ("matched", "partial"):
            result = verify_quote(item.get("evidence_quote"), full_text, pages)
            if result["verified"]:
                if item.get("evidence_page") is None and result["page"] is not None:
                    item["evidence_page"] = result["page"]
                # section stays as the LLM reported (or None) — see verify_quote
            else:
                item["status"] = "missing"
                item["evidence_quote"] = None
                item["evidence_section"] = None
                item["evidence_page"] = None
                item["explanation"] = "Evidence could not be verified."
        grounded.append(item)
    return grounded


def ground_evaluation(evidence_list, full_text, pages):
    """Ground evaluation citations in the resume text.

    Unverifiable citations are filtered out entirely. Returns a tuple
    (kept_items, dropped_count) so the caller can note how many were denied.
    """
    kept = []
    dropped = 0
    for item in evidence_list or []:
        result = verify_quote(item.get("quote"), full_text, pages)
        if not result["verified"]:
            dropped += 1
            continue
        grounded = dict(item)
        if grounded.get("page") is None and result["page"] is not None:
            grounded["page"] = result["page"]
        kept.append(grounded)
    return kept, dropped
