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


def test_hf_key_pattern():
    token = "hf_" + "aB3dEf4G" * 4
    text, kinds = redact(token)
    assert token not in text
    assert kinds == ["hf_key"]
    assert "[redacted:hf_key]" in text


def test_gitlab_npm_pypi_stripe_patterns():
    gitlab = "glpat-" + "aB3dEf4GhI2jKlMn" * 2
    npm = "npm_" + "a1B2c3D4e5F6g7H8i9J0" * 2
    pypi = "pypi-" + "Aa1bB2cC3dD4eE5f" * 2
    stripe = "sk_live_" + "aB3dEf4GhI"
    text, kinds = redact(" ".join([gitlab, npm, pypi, stripe]))
    for token in (gitlab, npm, pypi, stripe):
        assert token not in text
    assert set(kinds) == {"gitlab_token", "npm_token", "pypi_token",
                          "stripe_live_key"}


def test_google_key_widened_beyond_35():
    long_key = "AIza" + "A1b2C3d4E5" * 5
    text, kinds = redact(long_key)
    assert kinds == ["google_api_key"]
    assert "[redacted:google_api_key]" in text


def test_redact_value_sensitive_key_without_pattern():
    out = redact_value({"password": "hunter2", "access_token": "abc123"})
    assert out["password"] == "[redacted]"
    assert out["access_token"] == "[redacted]"


def test_redact_value_sensitive_key_with_pattern():
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    out = redact_value({"api_key": key})
    assert key not in out["api_key"]
    assert "[redacted:openai_key]" in out["api_key"]


def test_redact_value_non_sensitive_key_untouched():
    out = redact_value({"role": "user", "content": "hello", "count": 3})
    assert out == {"role": "user", "content": "hello", "count": 3}
