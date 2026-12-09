"""Redaction tests: key shapes, bearer tokens, false positives."""

from context_monitor.redact import redact


def test_openai_style_key():
    key = "sk-" + "abcdEF1234ghiJKL56"
    text, kinds = redact("use " + key + " end")
    assert "***" not in text
    assert key not in text
    assert "[redacted:openai_key]" in text
    assert kinds == ["openai_key"]


def test_bearer_token():
    text, kinds = redact("Authorization: Bearer abcdefghijklmnop")
    assert "abcdefghijklmnop" not in text
    assert "[redacted:bearer]" in text
    assert "bearer" in kinds


def test_aws_and_github_tokens():
    text, kinds = redact("AKIAIOSFODNN7EXAMPLE and ghp_" + "a" * 36)
    assert "AKIAIOSFODNN7EXAMPLE" not in text
    assert ("ghp_" + "a" * 36) not in text
    assert set(kinds) == {"aws_key", "github_token"}


def test_plain_text_untouched():
    text, kinds = redact("the system prompt talks about context windows")
    assert text == "the system prompt talks about context windows"
    assert kinds == []


def test_non_string_passthrough():
    assert redact(None) == (None, [])
    assert redact(42) == (42, [])