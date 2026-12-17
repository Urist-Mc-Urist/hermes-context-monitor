"""Capture tests: fake payloads, fail-open, overflow, usage merge, links, latency."""

import json
import threading
import time

from context_monitor.capture import CaptureSink
from context_monitor.config import DEFAULTS, load_config
from context_monitor.store import Store


def fake_pre_kwargs(rid="req-1", session_id="sess-1", **over):
    kwargs = {
        "task_id": "task-1",
        "turn_id": "turn-1",
        "api_request_id": rid,
        "session_id": session_id,
        "user_message": "hi",
        "conversation_history": [],
        "platform": "desktop",
        "model": "test-model",
        "provider": "test",
        "base_url": "",
        "api_mode": "chat",
        "api_call_count": 1,
        "retry_count": 0,
        "request_messages": [{"role": "user", "content": "hi"}],
        "system_prompt": "# Project Context\nrules",
        "message_count": 1,
        "tool_count": 2,
        "approx_input_tokens": 50,
        "request_char_count": 200,
        "max_tokens": 4096,
        "started_at": time.time(),
        "middleware_trace": [],
        "request": {"method": "POST", "body": {"tools": [
            {"name": "read_file", "description": "read a file",
             "parameters": {"type": "object"}},
        ]}},
    }
    kwargs.update(over)
    return kwargs


def make_sink(tmp_path, max_queue=200, **store_kwargs):
    store = Store(db_path=tmp_path / "cap.db", **store_kwargs)
    return CaptureSink(store, max_queue=max_queue, redact_enabled=True), store


def test_pre_builds_full_record(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs())
    sink.flush()
    record = store.get("req-1")
    assert record is not None
    assert record["session_id"] == "sess-1"
    assert record["turn_id"] == "turn-1"
    assert record["model"] == "test-model"
    assert record["tools"][0]["name"] == "read_file"
    assert record["system_prompt"] == "# Project Context\nrules"
    assert record["status"] == "pending"


def test_host_capped_request_flags_record(tmp_path):
    """The host swaps the request payload for a marker over its char cap."""
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs(
        request={"_truncated": True, "original_type": "dict", "preview": "x"}))
    sink.flush()
    record = store.get("req-1")
    assert record["tools"] == []
    assert record["truncated"] == 1


def test_sections_computed_at_write_time(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs(
        system_prompt="# Project Context\nrules\n# Hermes runtime environment\nfacts"))
    sink.flush()
    record = store.get("req-1")
    labels = [section["label"] for section in record["sections"]]
    assert labels == ["project context", "runtime environment"]


def test_post_merges_usage(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs())
    sink.on_post_api_request(api_request_id="req-1", usage={"prompt_tokens": 77},
                             finish_reason="stop", ended_at=time.time(),
                             api_duration=1.5)
    sink.flush()
    record = store.get("req-1")
    assert record["status"] == "ok"
    assert record["usage"]["prompt_tokens"] == 77
    assert record["finish_reason"] == "stop"


def test_error_marks_record(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs())
    sink.on_api_request_error(
        api_request_id="req-1", status_code=429, retry_count=1, retryable=True,
        reason="rate_limit", error={"type": "RateLimitError", "message": "slow down"},
        ended_at=time.time(), api_duration=0.2)
    sink.flush()
    record = store.get("req-1")
    assert record["status"] == "error"
    assert record["error"]["status_code"] == 429
    assert record["error"]["type"] == "RateLimitError"


def test_callbacks_fail_open(tmp_path):
    sink, store = make_sink(tmp_path)

    class PoisonStore:
        def insert(self, record):
            raise RuntimeError("db on fire")

        def update(self, rid, **fields):
            raise RuntimeError("db on fire")

    sink._store = PoisonStore()
    sink.on_pre_api_request(**fake_pre_kwargs())
    sink.on_post_api_request(api_request_id="req-1", usage={})
    sink.on_api_request_error(api_request_id="req-1", error={})
    sink.flush()  # worker-side failures are caught and logged, never raised


def test_queue_overflow_drops_oldest(tmp_path):
    sink, store = make_sink(tmp_path, max_queue=3)
    # Worker not started: items accumulate, overflow drops the oldest.
    for i in range(5):
        sink.on_pre_api_request(**fake_pre_kwargs(rid="req-%d" % i))
    assert sink._queue.qsize() <= 3
    assert sink.dropped >= 1
    ids = []
    while not sink._queue.empty():
        ids.append(sink._queue.get_nowait()[1]["api_request_id"])
    assert "req-0" not in ids
    assert "req-4" in ids


def test_aux_record_carries_aux_task(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_auxiliary_call(**fake_pre_kwargs(rid="aux-1", aux_task="plugin_fork"))
    sink.flush()
    record = store.get("aux-1")
    assert record["aux_task"] == "plugin_fork"


def test_subagent_links_attach_to_child_records(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_subagent_start(parent_session_id="parent-1", parent_turn_id="turn-9",
                           child_session_id="child-1", child_subagent_id="sub-1",
                           child_role="leaf")
    sink.on_pre_api_request(**fake_pre_kwargs(rid="req-c", session_id="child-1"))
    sink.flush()
    record = store.get("req-c")
    assert record["parent_session_id"] == "parent-1"
    assert record["child_subagent_id"] == "sub-1"
    assert record["child_role"] == "leaf"


def test_post_compaction_stored(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_post_compaction(session_id="sess-1", old_session_id="",
                            kind="proactive", reason="token_threshold",
                            before_tokens=90000, after_tokens=30000,
                            messages_removed=12)
    sink.flush()
    rows = store.list_compactions("sess-1")
    assert len(rows) == 1
    assert rows[0]["kind"] == "proactive"
    assert rows[0]["before_tokens"] == 90000
    assert rows[0]["after_tokens"] == 30000
    assert rows[0]["messages_removed"] == 12


def test_post_compaction_without_session_is_dropped(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_post_compaction(session_id="", kind="proactive")
    sink.flush()
    assert store.list_compactions("") == []


def test_sink_backfills_once_at_worker_start(tmp_path):
    """The worker runs the one-shot backfill exactly once on start."""
    sink, store = make_sink(tmp_path)
    calls = []
    done = threading.Event()

    class RecordingStore:
        def backfill_breakdown(self):
            calls.append(1)
            done.set()

        def insert(self, record):
            pass

        def update(self, rid, **fields):
            pass

        def insert_compaction(self, record):
            pass

    sink._store = RecordingStore()
    sink.start()
    assert done.wait(timeout=5), "backfill never ran at worker start"
    sink.shutdown()
    assert len(calls) == 1


def test_redaction_runs_before_write(tmp_path):
    sink, store = make_sink(tmp_path)
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    sink.on_pre_api_request(**fake_pre_kwargs(
        system_prompt="key " + key + " here",
        request_messages=[{"role": "user",
                           "content": "token Bearer abcdefghijklmnopqrstuvwx"}]))
    sink.flush()
    record = store.get("req-1")
    assert key not in record["system_prompt"]
    assert "[redacted:openai_key]" in record["system_prompt"]
    assert "abcdefghijklmnopqrstuvwx" not in record["messages"][0]["content"]


def test_body_column_redacted_and_headers_stripped(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs(
        request_messages=[{"role": "user",
                           "content": "token Bearer abcdefghijklmnopqrstuvwx"}],
        request={"method": "POST", "body": {
            "tools": [{"name": "read_file", "description": "read"}],
            "messages": [{"role": "user",
                          "content": "token Bearer abcdefghijklmnopqrstuvwx"}],
            "extra_headers": {"x-custom": "abcdefghijklmnop"},
        }}))
    sink.flush()
    record = store.get("req-1")
    blob = json.dumps([record["system_prompt"], record["messages"],
                       record["tools"], record["body"]])
    assert "abcdefghijklmnopqrstuvwx" not in blob
    assert "abcdefghijklmnop" not in blob
    assert "extra_headers" not in record["body"]


def test_list_shaped_content_redacted(tmp_path):
    sink, store = make_sink(tmp_path)
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    sink.on_pre_api_request(**fake_pre_kwargs(
        request_messages=[{"role": "tool", "content": [
            {"type": "text", "text": "result " + key},
        ]}]))
    sink.flush()
    record = store.get("req-1")
    content = record["messages"][0]["content"]
    assert isinstance(content, list)
    assert key not in content[0]["text"]
    assert "[redacted:openai_key]" in content[0]["text"]


def test_config_defaults_and_overrides():
    assert load_config(None) == DEFAULTS

    class FakeCtx:
        def get_config(self, key, default=None):
            return {"retention_requests": 10}.get(key, default)

    config = load_config(FakeCtx())
    assert config["retention_requests"] == 10
    assert config["capture_enabled"] is True

    class BrokenCtx:
        def get_config(self, key, default=None):
            raise RuntimeError("no config")

    assert load_config(BrokenCtx()) == DEFAULTS


def test_agent_thread_latency_under_5ms(tmp_path):
    sink, store = make_sink(tmp_path, max_queue=10000)
    kwargs = fake_pre_kwargs()
    iterations = 200
    start = time.perf_counter()
    for i in range(iterations):
        sink.on_pre_api_request(**dict(kwargs, api_request_id="req-%d" % i))
    elapsed = time.perf_counter() - start
    avg_ms = (elapsed / iterations) * 1000
    assert avg_ms < 5.0, "avg capture cost %.2f ms exceeds 5 ms" % avg_ms
    print("capture callback avg: %.3f ms over %d iterations" % (avg_ms, iterations))
    sink.flush()


def test_duration_ms_is_milliseconds(tmp_path):
    """The host sends api_duration in seconds; the stored column is ms."""
    sink, store = make_sink(tmp_path)
    sink.on_pre_api_request(**fake_pre_kwargs())
    sink.on_post_api_request(api_request_id="req-1", usage={},
                             api_duration=1.5)
    sink.flush()
    record = store.get("req-1")
    assert record["duration_ms"] == 1500.0


def test_aux_error_marks_record(tmp_path):
    """A failed auxiliary call is stored as an error, not as ok."""
    sink, store = make_sink(tmp_path)
    sink.on_pre_auxiliary_call(**fake_pre_kwargs(rid="aux-1",
                                                 aux_task="compression"))
    sink.on_post_auxiliary_call(api_request_id="aux-1",
                                error="TimeoutError: timed out",
                                error_type="TimeoutError",
                                usage=None, ended_at=time.time(),
                                api_duration=2.0)
    sink.flush()
    record = store.get("aux-1")
    assert record["status"] == "error"
    assert record["error"]["type"] == "TimeoutError"
    assert record["error"]["message"] == "TimeoutError: timed out"
    assert record["duration_ms"] == 2000.0


def test_aux_success_marks_ok(tmp_path):
    sink, store = make_sink(tmp_path)
    sink.on_pre_auxiliary_call(**fake_pre_kwargs(rid="aux-2",
                                                 aux_task="compression"))
    sink.on_post_auxiliary_call(api_request_id="aux-2",
                                usage={"prompt_tokens": 5},
                                finish_reason="stop", ended_at=time.time(),
                                api_duration=1.0)
    sink.flush()
    record = store.get("aux-2")
    assert record["status"] == "ok"
    assert record["usage"]["prompt_tokens"] == 5


def test_error_content_redacted(tmp_path):
    """Provider error text that echoes a key is redacted before the write."""
    sink, store = make_sink(tmp_path)
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    sink.on_pre_api_request(**fake_pre_kwargs())
    sink.on_api_request_error(
        api_request_id="req-1", status_code=401,
        error={"type": "AuthenticationError",
               "message": "invalid key " + key + " rejected"},
        ended_at=time.time(), api_duration=0.1)
    sink.flush()
    record = store.get("req-1")
    assert key not in record["error"]["message"]
    assert "[redacted:openai_key]" in record["error"]["message"]


def test_base_url_credentials_stripped(tmp_path):
    """Userinfo credentials never reach the base_url column."""
    sink, store = make_sink(tmp_path)
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    sink.on_pre_api_request(**fake_pre_kwargs(
        base_url="https://user:" + key + "@provider.example.com/v1"))
    sink.flush()
    record = store.get("req-1")
    assert key not in record["base_url"]
    assert "user:" not in record["base_url"]
    assert "provider.example.com/v1" in record["base_url"]


def test_base_url_query_key_redacted(tmp_path):
    """A key-shaped value in the query is pattern-redacted, host kept."""
    sink, store = make_sink(tmp_path)
    key = "sk-" + "abcdEF1234ghiJKL56abcd"
    sink.on_pre_api_request(**fake_pre_kwargs(
        base_url="https://provider.example.com/v1?api_key=***" + key))
    sink.flush()
    record = store.get("req-1")
    assert key not in record["base_url"]
    assert "[redacted:openai_key]" in record["base_url"]
    assert "provider.example.com/v1" in record["base_url"]


def test_config_disable_switch():
    """capture_enabled=False through the config layer disables capture."""
    class Ctx:
        def get_config(self, key, default):
            if key == "capture_enabled":
                return False
            return default
    config = load_config(Ctx())
    assert config["capture_enabled"] is False


def test_shutdown_flushes_pending_records(tmp_path):
    """shutdown() drains the queue so queued records are not lost."""
    sink, store = make_sink(tmp_path)
    for rid in ("req-1", "req-2", "req-3"):
        sink.on_pre_api_request(**fake_pre_kwargs(rid=rid))
    sink.shutdown()
    for rid in ("req-1", "req-2", "req-3"):
        assert store.get(rid) is not None


def test_worker_survives_bad_record(tmp_path):
    """A record that raises in insert does not kill the worker thread."""
    sink, store = make_sink(tmp_path)
    state = {"calls": 0}
    real_insert = store.insert

    def flaky_insert(record):
        state["calls"] += 1
        if state["calls"] == 1:
            raise ValueError("boom")
        return real_insert(record)

    store.insert = flaky_insert
    sink.start()
    sink.on_pre_api_request(**fake_pre_kwargs(rid="bad-1"))
    sink.on_pre_api_request(**fake_pre_kwargs(rid="good-1"))
    deadline = time.time() + 5.0
    while time.time() < deadline and store.get("good-1") is None:
        time.sleep(0.02)
    assert store.get("good-1") is not None
    assert sink._worker.is_alive()
    sink.shutdown()
