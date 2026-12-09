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
    ("github_fine_grained", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("google_api_key", re.compile(r"\bAIza[A-Za-z0-9_-]{35}\b")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b")),
    ("pem_private_key", re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
        re.DOTALL)),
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


def redact_value(value):
    """Redact every string inside nested lists and dicts.

    Message content arrives as a string or as a list of parts (multimodal
    and tool results). The pass must reach both shapes. Non-string leaves
    pass through untouched, and containers are copied, never mutated.
    """
    if isinstance(value, str):
        return redact(value)[0]
    if isinstance(value, list):
        return [redact_value(item) for item in value]
    if isinstance(value, tuple):
        return tuple(redact_value(item) for item in value)
    if isinstance(value, dict):
        return {key: redact_value(item) for key, item in value.items()}
    return value