"""Redaction tests: key shapes, bearer tokens, false positives."""

import json

from context_monitor.redact import redact, redact_value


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


def test_github_fine_grained_and_slack_tokens():
    pat = "github_pat_" + "aB3dEf4" * 4
    slack = "xoxb-" + "1234567890abcde"
    text, kinds = redact(pat + " and " + slack)
    assert pat not in text
    assert slack not in text
    assert set(kinds) == {"github_fine_grained", "slack_token"}


def test_google_key_needs_35_chars():
    real = "AIza" + "A1b2C3d4E5" * 3 + "f6G7h"
    short = "AIza" + "A1b2C3d4E5" * 3 + "f6G"
    assert len(real) - 4 == 35
    text, kinds = redact(real)
    assert kinds == ["google_api_key"]
    assert "[redacted:google_api_key]" in text
    assert redact(short)[1] == []


def test_jwt_three_segments():
    token = ("eyJ" + "hbGciOiJIUzI1NiJ9" + "." +
             "eyJ" + "zdWJqZWN0MTIzNDU2" + "." + "abc123SIG")
    text, kinds = redact("token " + token + " end")
    assert token not in text
    assert kinds == ["jwt"]


def test_pem_private_key_block():
    pem = ("-----BEGIN " + "PRIVATE KEY-----\n" + "aGVsbG8gd29ybGQ=\n" +
           "-----END " + "PRIVATE KEY-----")
    text, kinds = redact("material:\n" + pem)
    assert "PRIVATE KEY-----" not in text
    assert kinds == ["pem_private_key"]


def test_redact_value_recurses_containers():
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    value = [{"type": "text", "text": "key " + key},
             {"nested": {"deep": key}, "count": 7}]
    out = redact_value(value)
    blob = json.dumps(out)
    assert key not in blob
    assert "[redacted:openai_key]" in blob
    assert out[1]["count"] == 7


def test_redact_value_non_string_leaves():
    assert redact_value(42) == 42
    assert redact_value(None) is None
    assert redact_value(True) is True


def test_redact_value_tuple():
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    out = redact_value(("a", key))
    assert isinstance(out, tuple)
    assert key not in out[1]
    assert "[redacted:openai_key]" in out[1]