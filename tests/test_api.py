"""Dashboard backend tests: stub FastAPI, direct handler calls, fake websockets.

The tests force the soft-import stub path by blocking the fastapi import.
The handler defaults are fastapi sentinels, and a direct handler call needs
the stub's plain values. A host with fastapi mounts the real router; the
stub keeps these direct calls deterministic on any interpreter.
"""

import asyncio
import importlib.util
import json
import sys
import time
import types
from pathlib import Path

import pytest

from context_monitor.store import Store

ROOT = Path(__file__).resolve().parent.parent
API_PATH = ROOT / "dashboard" / "plugin_api.py"
SESSION = "20261209_120000_aaaa"


def load_api():
    # An attribute-less fastapi module makes the soft import raise ImportError,
    # so the module takes its stub path on interpreters that carry fastapi.
    saved = sys.modules.get("fastapi")
    sys.modules["fastapi"] = types.ModuleType("fastapi")
    try:
        spec = importlib.util.spec_from_file_location("ctxmon_plugin_api", API_PATH)
        if spec is None or spec.loader is None:
            raise ImportError("cannot load " + str(API_PATH))
        module = importlib.util.module_from_spec(spec)
        sys.modules["ctxmon_plugin_api"] = module
        spec.loader.exec_module(module)
    finally:
        if saved is None:
            sys.modules.pop("fastapi", None)
        else:
            sys.modules["fastapi"] = saved
    return module


@pytest.fixture()
def api(tmp_path, monkeypatch):
    module = load_api()
    store = Store(db_path=tmp_path / "api.db")
    monkeypatch.setattr(module, "_open_store", lambda: store)
    monkeypatch.setattr(module, "_plugin_settings", lambda: {})
    return module, store


def sample_record(rid="req-1", session_id=SESSION, **over):
    record = {
        "api_request_id": rid,
        "session_id": session_id,
        "turn_id": "turn-1",
        "task_id": "task-1",
        "started_at": time.time(),
        "status": "pending",
        "model": "test-model",
        "system_prompt": "# Project Context\nrules",
        "messages": [{"role": "user", "content": "hello"}],
        "tools": [{"name": "read_file", "description": "read a file"}],
    }
    record.update(over)
    return record


def test_health(api):
    module, store = api
    store.insert(sample_record())
    payload = module.health()
    assert payload["plugin"] == "hermes-context-monitor"
    assert payload["capture_enabled"] is True
    assert payload["refetch_busy_ms"] == 5000
    assert payload["store"]["requests"] == 1
    assert payload["store"]["schema_version"] == 1
    assert payload["retention"]["requests"] == 500


def test_sessions_lists(api):
    module, store = api
    store.insert(sample_record())
    payload = module.sessions()
    assert payload["sessions"][0]["session_id"] == SESSION
    assert payload["sessions"][0]["request_count"] == 1
    assert payload["links"] == []


def test_sessions_row_defaults_without_links(api):
    """Wave 18: a session with no links and no compactions carries null
    child fields, empty children, and lineage of self through the route."""
    module, store = api
    store.insert(sample_record())
    payload = module.sessions()
    row = payload["sessions"][0]
    assert row["parent_session_id"] is None
    assert row["child_subagent_id"] is None
    assert row["child_role"] is None
    assert row["children"] == []
    assert row["lineage"] == [SESSION]
    assert payload["links"] == []
    json.dumps(payload)


def test_sessions_carry_wave18_fields(api):
    """Wave 18: the frozen row contract through the dashboard handler.
    Every row carries the five new keys, links stay backward compatible,
    and the payload serializes."""
    module, store = api
    base = time.time()
    store.insert(sample_record(rid="req-p", session_id="parent-sid",
                               started_at=base))
    store.insert(sample_record(rid="req-c", session_id="child-sid",
                               started_at=base + 1,
                               parent_session_id="parent-sid",
                               child_session_id="child-sid",
                               child_subagent_id="sa-0", child_role="leaf"))
    store.insert_compaction({"session_id": "child-sid",
                             "old_session_id": "parent-sid", "at": base + 1})
    payload = module.sessions()
    rows = {row["session_id"]: row for row in payload["sessions"]}
    for row in payload["sessions"]:
        for key in ("parent_session_id", "child_subagent_id", "child_role",
                    "children", "lineage"):
            assert key in row
    parent = rows["parent-sid"]
    assert parent["parent_session_id"] is None
    assert parent["children"] == ["child-sid"]
    child = rows["child-sid"]
    assert child["parent_session_id"] == "parent-sid"
    assert child["child_subagent_id"] == "sa-0"
    assert child["child_role"] == "leaf"
    assert child["children"] == []
    assert child["lineage"] == ["parent-sid", "child-sid"]
    assert payload["links"] == [{
        "parent_session_id": "parent-sid",
        "child_session_id": "child-sid",
        "child_subagent_id": "sa-0",
        "child_role": "leaf",
    }]
    json.dumps(payload)


def test_session_turns(api):
    module, store = api
    store.insert(sample_record(rid="req-1", turn_id="turn-1"))
    store.insert(sample_record(rid="req-2", turn_id="turn-1", api_call_count=2))
    payload = module.session_turns(SESSION)
    assert payload["session_id"] == SESSION
    assert [turn["api_request_id"] for turn in payload["turns"]] == ["req-1", "req-2"]


def test_request_detail_roundtrip(api):
    module, store = api
    store.insert(sample_record())
    record = module.request_detail("req-1")
    assert record["system_prompt"] == "# Project Context\nrules"
    assert record["messages"][0]["content"] == "hello"


def test_request_detail_unknown_is_404(api):
    module, _ = api
    with pytest.raises(module.HTTPException) as excinfo:
        module.request_detail("missing")
    assert excinfo.value.status_code == 404


def test_search_requires_query(api):
    module, _ = api
    with pytest.raises(module.HTTPException) as excinfo:
        module.search("   ")
    assert excinfo.value.status_code == 400


def test_search_results_exclude_payload(api):
    module, store = api
    store.insert(sample_record(system_prompt="unique-search-marker"))
    payload = module.search("unique-search-marker")
    assert payload["count"] == 1
    assert payload["results"][0]["api_request_id"] == "req-1"
    assert "system_prompt" not in payload["results"][0]


def test_session_compactions(api):
    module, store = api
    store.insert_compaction({
        "session_id": SESSION, "old_session_id": "", "kind": "proactive",
        "reason": "token_threshold", "before_tokens": 90000, "after_tokens": 30000,
        "messages_removed": 12, "at": time.time(),
    })
    store.insert_compaction({
        "session_id": SESSION, "old_session_id": "", "kind": "micro",
        "reason": "tool_result_prune", "before_tokens": None, "after_tokens": None,
        "messages_removed": None, "at": time.time(),
    })
    payload = module.session_compactions(SESSION)
    assert payload["session_id"] == SESSION
    assert len(payload["compactions"]) == 2
    assert payload["compactions"][0]["kind"] == "proactive"
    assert payload["compactions"][0]["before_tokens"] == 90000
    assert payload["compactions"][1]["kind"] == "micro"


def test_session_turns_carry_wave13_fields(api):
    """The frozen turn row contract, through the dashboard handler."""
    module, store = api
    store.insert(sample_record(rid="req-1", usage={"prompt_tokens": 4321}))
    store.insert(sample_record(rid="aux-1", aux_task="compression"))
    payload = module.session_turns(SESSION)
    turns = payload["turns"]
    assert turns[0]["aux_task"] is None
    assert turns[0]["usage"] == {"prompt_tokens": 4321}
    assert turns[0]["breakdown"]["user_chars"] == 5
    assert turns[1]["aux_task"] == "compression"
    assert turns[1]["usage"] is None
    # The dashboard serves rows as JSON. Rows must serialize.
    json.dumps(payload)


def test_session_turns_carry_breakdown_sequence(api):
    """Wave 17: the ordered sequence reaches the renderer unchanged."""
    module, store = api
    prompt = "# Project Context\nrules"
    store.insert(sample_record(
        system_prompt=prompt,
        messages=[{"role": "user", "content": "hello"}],
    ))
    payload = module.session_turns(SESSION)
    sequence = payload["turns"][0]["breakdown"]["sequence"]
    assert sequence == [{"role": "system", "chars": len(prompt)},
                        {"role": "user", "chars": 5}]
    # The dashboard serves rows as JSON. The sequence must serialize.
    json.dumps(payload)


def test_request_detail_carries_breakdown_sequence(api):
    """Wave 17: request_detail parses the breakdown with the sequence."""
    module, store = api
    prompt = "# Project Context\nrules"
    store.insert(sample_record(
        system_prompt=prompt,
        messages=[{"role": "system", "content": prompt},
                  {"role": "user", "content": "hello"}],
    ))
    record = module.request_detail("req-1")
    sequence = record["breakdown"]["sequence"]
    assert sequence == [{"role": "system", "chars": len(prompt)},
                        {"role": "user", "chars": 5}]
    assert [entry["role"] for entry in sequence].count("system") == 1
    json.dumps(record)


def test_session_compactions_carry_links(api):
    """The frozen link contract, through the dashboard handler."""
    module, store = api
    base = time.time()
    store.insert(sample_record(rid="old-1", session_id="old-sid", started_at=base))
    store.insert(sample_record(rid="aux-comp", session_id="",
                               aux_task="compression", started_at=base + 1))
    store.insert_compaction({"session_id": "old-sid", "old_session_id": "",
                             "kind": "summarize", "at": base + 2})
    payload = module.session_compactions("old-sid")
    row = payload["compactions"][0]
    assert row["before"] == {"api_request_id": "old-1", "session_id": "old-sid",
                             "index": 1}
    assert row["after"] is None
    assert row["compression"] == {"api_request_id": "aux-comp", "session_id": "",
                                  "index": 1}
    json.dumps(payload)


def test_clear_requires_confirmation_header(api):
    module, store = api
    store.insert(sample_record())
    with pytest.raises(module.HTTPException) as excinfo:
        module.clear()
    assert excinfo.value.status_code == 400
    with pytest.raises(module.HTTPException):
        module.clear("delete")
    assert store.stats()["requests"] == 1


def test_clear_wipes(api):
    module, store = api
    store.insert(sample_record())
    store.insert_compaction({"session_id": SESSION, "kind": "proactive",
                             "at": time.time()})
    payload = module.clear("wipe")
    assert payload["cleared"] is True
    assert store.stats()["requests"] == 0
    assert store.list_compactions(SESSION) == []


def test_clear_wipes_via_body(api):
    module, store = api
    store.insert(sample_record())
    payload = module.clear(None, {"confirm": "wipe"})
    assert payload["cleared"] is True
    assert store.stats()["requests"] == 0


def test_clear_body_wrong_value_fails(api):
    module, store = api
    store.insert(sample_record())
    with pytest.raises(module.HTTPException) as excinfo:
        module.clear(None, {"confirm": "yes"})
    assert excinfo.value.status_code == 400
    assert store.stats()["requests"] == 1


def test_clear_header_contract():
    module = load_api()
    assert module.CLEAR_CONFIRM_HEADER == "x-context-monitor-confirm"
    assert module.CLEAR_CONFIRM_VALUE == "wipe"


def test_profile_scope_fails_closed_on_explicit_profile(api):
    module, _ = api

    async def run():
        agen = module._profile_request_scope("work")
        try:
            await agen.__anext__()
        except module.HTTPException as exc:
            return exc.status_code
        return None

    # hermes_cli is not importable under the test interpreter, so the helper
    # is absent and an explicit profile must fail closed with 501.
    assert asyncio.run(run()) == 501


def test_profile_scope_allows_empty(api):
    module, _ = api

    async def run():
        agen = module._profile_request_scope(None)
        async for _ in agen:
            pass
        return "ok"

    assert asyncio.run(run()) == "ok"


class FakeWebSocket:
    """Times out once, then reports disconnect."""

    def __init__(self):
        self.calls = 0
        self.accepted = False
        self.closed = None
        self.sent = []

    async def accept(self):
        self.accepted = True

    async def receive(self):
        self.calls += 1
        if self.calls >= 2:
            return {"type": "websocket.disconnect"}
        raise asyncio.TimeoutError

    async def send_json(self, payload):
        self.sent.append(payload)

    async def close(self, code=None):
        self.closed = code


class FakeFingerprintStore:
    def __init__(self):
        self.calls = 0

    def fingerprint(self):
        self.calls += 1
        return (self.calls, float(self.calls))


def test_ws_unauthorized_closes(api):
    module, _ = api
    module._ws_upgrade_authorized = lambda ws: False
    ws = FakeWebSocket()
    asyncio.run(module.events(ws))
    assert ws.closed == 1008
    assert ws.accepted is False
    assert ws.sent == []


def test_ws_pushes_on_capture(api):
    module, _ = api
    module._ws_upgrade_authorized = lambda ws: True
    module.EVENT_POLL_SECONDS = 0.01
    fake_store = FakeFingerprintStore()
    module._open_store = lambda: fake_store
    ws = FakeWebSocket()
    asyncio.run(module.events(ws))
    assert ws.accepted is True
    assert ws.sent[0]["type"] == "hello"
    assert ws.sent[1]["type"] == "capture"
    assert ws.sent[1]["requests"] == 2


def test_search_clamps_limit(api, monkeypatch):
    """The /search limit is clamped to [1, SEARCH_LIMIT_MAX] before the store."""
    module, store = api
    captured = {}
    real_search = store.search

    def spy(query, limit=None):
        captured["limit"] = limit
        return real_search(query, limit=limit)

    monkeypatch.setattr(store, "search", spy)
    module.search(q="hello", limit=10000)
    assert captured["limit"] == module.SEARCH_LIMIT_MAX
    module.search(q="hello", limit=0)
    assert captured["limit"] == 1


def test_health_payload_full_shape(api):
    """health() carries every documented key, not just the six checked."""
    module, store = api
    payload = module.health()
    assert payload["plugin"] == "hermes-context-monitor"
    assert payload["version"] == "0.1.0"
    assert payload["capture_enabled"] is True
    assert payload["redact_enabled"] is True
    assert payload["refetch_busy_ms"] == 5000
    for key in ("schema_version", "requests", "payload_bytes", "fts_active"):
        assert key in payload["store"]
    for key in ("requests", "days", "max_request_bytes", "max_total_bytes"):
        assert key in payload["retention"]
    assert "at" in payload


def test_plugin_settings_cache_invalidates(tmp_path, monkeypatch):
    """The config parse is cached and re-parses when config.yaml changes."""
    module = load_api()
    config = tmp_path / "config.yaml"
    config.write_text(
        "plugins:\n  entries:\n    hermes-context-monitor:\n"
        "      settings:\n        retention_requests: 500\n")
    monkeypatch.setattr(module, "_hermes_home", lambda: tmp_path)
    module._CONFIG_CACHE.update({"mtime_ns": None, "size": None, "settings": {}})
    first = module._plugin_settings()
    assert first == {"retention_requests": 500}
    assert module._plugin_settings() is first
    config.write_text(
        "plugins:\n  entries:\n    hermes-context-monitor:\n"
        "      settings:\n        retention_requests: 99999\n")
    second = module._plugin_settings()
    assert second == {"retention_requests": 99999}
    assert second is not first
