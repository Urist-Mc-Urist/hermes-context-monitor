"""Dashboard backend tests: stub FastAPI, direct handler calls, fake websockets.

The hermes environments on this machine carry a broken fastapi import, so
these tests exercise plugin_api.py through its own soft-import stubs. The
real host mounts the same router with the real FastAPI stack.
"""

import asyncio
import importlib.util
import sys
import time
from pathlib import Path

import pytest

from context_monitor.store import Store

ROOT = Path(__file__).resolve().parent.parent
API_PATH = ROOT / "dashboard" / "plugin_api.py"
SESSION = "20261209_120000_aaaa"


def load_api():
    spec = importlib.util.spec_from_file_location("ctxmon_plugin_api", API_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules["ctxmon_plugin_api"] = module
    spec.loader.exec_module(module)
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


def test_diff_requires_both_ids(api):
    module, _ = api
    with pytest.raises(module.HTTPException) as excinfo:
        module.diff("", "req-1")
    assert excinfo.value.status_code == 400


def test_diff_unknown_id_is_404(api):
    module, store = api
    store.insert(sample_record())
    with pytest.raises(module.HTTPException) as excinfo:
        module.diff("req-1", "missing")
    assert excinfo.value.status_code == 404


def test_diff_prompt_and_messages(api):
    module, store = api
    store.insert(sample_record(
        rid="req-1",
        system_prompt="# Project Context\nold rules",
        messages=[{"role": "user", "content": "hello"},
                  {"role": "assistant", "content": "old answer"}],
        tools=[{"name": "read_file"}]))
    store.insert(sample_record(
        rid="req-2",
        system_prompt="# Project Context\nnew rules",
        messages=[{"role": "user", "content": "hello"},
                  {"role": "assistant", "content": "new answer"},
                  {"role": "user", "content": "follow up"}],
        tools=[{"name": "read_file"}, {"name": "write_file"}]))
    payload = module.diff("req-1", "req-2")
    assert payload["system_prompt"]["changed"] is True
    assert payload["messages"]["common_prefix"] == 1
    assert len(payload["messages"]["changed"]) == 1
    assert len(payload["messages"]["added"]) == 1
    assert payload["tools"]["added"] == ["write_file"]
    assert payload["tools"]["removed"] == []
    assert "System prompt changed" in payload["cache_impact"]


def test_diff_messages_appended_only(api):
    module = load_api()
    left = {"api_request_id": "a", "system_prompt": "same",
            "messages": [{"role": "user", "content": "hi"}], "tools": []}
    right = {"api_request_id": "b", "system_prompt": "same",
             "messages": [{"role": "user", "content": "hi"},
                          {"role": "assistant", "content": "yo"}], "tools": []}
    payload = module.diff_records(left, right)
    assert payload["system_prompt"]["changed"] is False
    assert len(payload["messages"]["added"]) == 1
    assert payload["messages"]["changed"] == []
    assert "appended" in payload["cache_impact"]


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
    payload = module.clear("wipe")
    assert payload["cleared"] is True
    assert store.stats()["requests"] == 0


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