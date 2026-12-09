"""Pattern redaction over stored content. Runs before the write.

The hook sanitizer only redacts sensitive dict keys in the sanitized
request body; raw request_messages and system_prompt arrive unredacted
(docs/DESIGN.md, Ground truth). This module is the plugin's own pass.
"""

import re

_PATTERNS = (
    ("openai_key", re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b")),
    ("hf_key", re.compile(r"\bhf_[A-Za-z0-9]{20,}\b")),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("github_token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b")),
    ("bearer", re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{16,}")),
)


def redact(text):
    """Return (redacted_text, kinds). kinds lists the patterns that fired."""
    if not isinstance(text, str) or not text:
        return text, []
    kinds = []
    for kind, pattern in _PATTERNS:
        if pattern.search(text):
            kinds.append(kind)
            text = pattern.sub("[redacted:%s]" % kind, text)
    return text, kinds