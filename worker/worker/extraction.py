"""PDF text extraction (per page) with scanned-PDF detection."""

import fitz  # pymupdf

# Below this many stripped characters of total text we treat the PDF as
# image-only (scanned) and refuse to analyze it.
MIN_TEXT_CHARS = 50


class ScannedPdfError(Exception):
    """Raised when a PDF has no usable text layer (image-only / scanned)."""


def extract_per_page(pdf_bytes):
    """Extract text from a PDF, one string per page.

    Returns a list of page texts (page 1 -> index 0). Raises ScannedPdfError
    when the PDF is unparsable or its total text is too short to be a real
    text-layer resume (image-only / scanned document).
    """
    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise ScannedPdfError(f"Could not parse PDF: {exc}") from exc

    try:
        pages = [page.get_text() or "" for page in doc]
    finally:
        doc.close()

    if len("".join(pages).strip()) < MIN_TEXT_CHARS:
        raise ScannedPdfError(
            "PDF has no usable text layer (fewer than "
            f"{MIN_TEXT_CHARS} characters of extractable text — "
            "likely a scanned or image-only document)."
        )
    return pages


def total_text(pages):
    """Join per-page texts into the full resume text."""
    return "\n\n".join(pages)
