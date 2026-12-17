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
    ("gitlab_token", re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b")),
    ("npm_token", re.compile(r"\bnpm_[A-Za-z0-9]{20,}\b")),
    ("pypi_token", re.compile(r"\bpypi-[A-Za-z0-9_-]{20,}\b")),
    ("stripe_live_key", re.compile(r"\b[rs]k_live_[A-Za-z0-9]{10,}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("google_api_key", re.compile(r"\bAIza[A-Za-z0-9_-]{35,}\b")),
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
    pass through untouched, and containers are copied, never mutated. A value
    under a credential-shaped key is redacted even when it matches no pattern.
    """
    if isinstance(value, str):
        return redact(value)[0]
    if isinstance(value, list):
        return [redact_value(item) for item in value]
    if isinstance(value, tuple):
        return tuple(redact_value(item) for item in value)
    if isinstance(value, dict):
        return {key: (_redact_sensitive(item) if _is_sensitive_key(key)
                      else redact_value(item))
                for key, item in value.items()}
    return value


_SENSITIVE_KEY_NAMES = frozenset((
    "password", "passwd", "secret", "token", "api_key", "apikey",
    "access_token", "refresh_token", "private_key", "credential",
    "credentials", "client_secret", "authorization", "auth",
))


def _is_sensitive_key(key):
    """True when a dict key names a credential-shaped field."""
    if not isinstance(key, str):
        return False
    name = key.strip().lower().replace("-", "_")
    if name in _SENSITIVE_KEY_NAMES:
        return True
    return name.endswith(("_token", "_secret", "_password", "_api_key",
                          "_apikey", "_credential", "_credentials"))


def _redact_sensitive(value):
    """Redact a value that sits under a sensitive key.

    A credential under a key named password or token is sensitive even when
    it matches no pattern, so a non-matching non-empty string is replaced
    outright. Containers are walked; non-string leaves pass through.
    """
    if isinstance(value, str):
        redacted, kinds = redact(value)
        if kinds:
            return redacted
        return "[redacted]" if value else value
    if isinstance(value, list):
        return [_redact_sensitive(item) for item in value]
    if isinstance(value, tuple):
        return tuple(_redact_sensitive(item) for item in value)
    if isinstance(value, dict):
        return {key: (_redact_sensitive(item) if _is_sensitive_key(key)
                      else redact_value(item))
                for key, item in value.items()}
    return value
