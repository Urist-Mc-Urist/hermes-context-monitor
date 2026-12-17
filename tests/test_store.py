"""Store tests: write, read, prune, FTS fallback, size cap, total cap."""

import json
import sqlite3
import threading
import time

import pytest

from context_monitor.sections import classify
from context_monitor.store import (REQUEST_COLUMNS, Store, _content_chars,
                                   _derive_breakdown, _load_json)

SESSION = "20261209_120000_aaaa"


def make_store(tmp_path, **kwargs):
    return Store(db_path=tmp_path / "test.db", **kwargs)


def sample_record(rid="req-1", session_id=SESSION, **over):
    record = {
        "api_request_id": rid,
        "session_id": session_id,
        "turn_id": "turn-1",
        "task_id": "task-1",
        "api_call_count": 1,
        "retry_count": 0,
        "platform": "cli",
        "model": "test-model",
        "provider": "test",
        "base_url": "",
        "api_mode": "chat",
        "message_count": 2,
        "tool_count": 1,
        "approx_input_tokens": 100,
        "request_char_count": 500,
        "max_tokens": 4096,
        "started_at": time.time(),
        "status": "pending",
        "system_prompt": "# Project Context\nrules",
        "messages": [{"role": "user", "content": "hello"}],
        "tools": [{"name": "read_file", "description": "read a file"}],
    }
    record.update(over)
    return record


def test_init_creates_schema(tmp_path):
    store = make_store(tmp_path)
    stats = store.stats()
    assert stats["schema_version"] == 1
    assert stats["requests"] == 0


def test_init_chmods_db_file_owner_only(tmp_path):
    db_path = tmp_path / "test.db"
    Store(db_path=db_path)
    assert db_path.exists()
    assert db_path.stat().st_mode & 0o777 == 0o600


def test_get_and_list_turns_agree_on_malformed_json(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record())
    conn = sqlite3.connect(store.db_path)
    conn.execute("UPDATE requests SET usage = '{not json' WHERE api_request_id = 'req-1'")
    conn.commit()
    conn.close()
    record = store.get("req-1")
    assert record["usage"] is None
    turns = store.list_turns(SESSION)
    assert turns[0]["usage"] is None


def test_insert_and_get_roundtrip(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record())
    record = store.get("req-1")
    assert record is not None
    assert record["session_id"] == SESSION
    assert record["system_prompt"] == "# Project Context\nrules"
    assert record["messages"][0]["content"] == "hello"
    assert record["tools"][0]["name"] == "read_file"


def test_insert_without_id_raises(tmp_path):
    store = make_store(tmp_path)
    try:
        store.insert(sample_record(rid=""))
        raise AssertionError("expected ValueError")
    except ValueError:
        pass


def test_usage_merge(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record())
    assert store.update("req-1", status="ok", usage={"prompt_tokens": 123},
                        finish_reason="stop")
    record = store.get("req-1")
    assert record["status"] == "ok"
    assert record["usage"]["prompt_tokens"] == 123


def test_size_cap_truncates(tmp_path):
    store = make_store(tmp_path, max_request_bytes=300)
    store.insert(sample_record(system_prompt="y" * 5000, messages=[], tools=[]))
    record = store.get("req-1")
    assert record["truncated"] == 1
    assert record["system_prompt"].endswith("[truncated]")
    assert record["stored_payload_bytes"] <= 300


def test_size_cap_trims_messages(tmp_path):
    store = make_store(tmp_path, max_request_bytes=2000)
    contents = [("m%02d" % i) + "x" * 495 for i in range(20)]
    messages = [{"role": "user", "content": content} for content in contents]
    store.insert(sample_record(messages=messages, tools=[]))
    record = store.get("req-1")
    assert record["truncated"] == 1
    assert record["stored_payload_bytes"] <= 2000
    kept = record["messages"]
    assert 0 < len(kept) < len(messages)
    assert kept[-1]["content"] == contents[-1]


def test_byte_caps_measure_utf8(tmp_path):
    store = make_store(tmp_path, max_request_bytes=100000)
    store.insert(sample_record(system_prompt="字" * 1000, messages=[]))
    record = store.get("req-1")
    # 1000 CJK chars are 3000 UTF-8 bytes. Character counting undercounts 3x.
    assert record["stored_payload_bytes"] >= 3000


def test_byte_cap_enforced_with_cjk(tmp_path):
    store = make_store(tmp_path, max_request_bytes=500)
    store.insert(sample_record(system_prompt="字" * 1000, messages=[], tools=[]))
    record = store.get("req-1")
    assert record["truncated"] == 1
    assert record["stored_payload_bytes"] <= 500
    # Byte-exact bound. A character-counting trim would store ~480 chars,
    # about 1440 bytes, and fail this assertion.
    assert len(record["system_prompt"].encode("utf-8")) <= 500


def test_same_rid_reinsert_dedupes_fts(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(rid="req-1", system_prompt="first attempt text"))
    store.insert(sample_record(rid="req-1", system_prompt="retry attempt text"))
    assert store.stats()["requests"] == 1
    assert store.search("retry attempt text") == ["req-1"]
    conn = sqlite3.connect(store.db_path)
    try:
        count = conn.execute(
            "SELECT COUNT(*) FROM requests_fts WHERE api_request_id = 'req-1'"
        ).fetchone()[0]
    finally:
        conn.close()
    assert count == 1


def test_sections_count_toward_cap(tmp_path):
    """The sections column duplicates prompt text; the cap counts it."""
    store = make_store(tmp_path, max_request_bytes=1000)
    prompt = "# Project Context\n" + "r" * 450
    store.insert(sample_record(system_prompt=prompt, messages=[], tools=[]))
    record = store.get("req-1")
    assert record["stored_payload_bytes"] <= 1000


def test_search_dedupes_legacy_fts_rows(tmp_path):
    """A pre-fix install may hold duplicate FTS rows for one rid."""
    store = make_store(tmp_path)
    store.insert(sample_record(rid="req-1", system_prompt="dedupe marker text"))
    conn = sqlite3.connect(store.db_path)
    with conn:
        conn.execute(
            "INSERT INTO requests_fts (api_request_id, content_text) "
            "VALUES (?, ?)", ("req-1", "dedupe marker text"))
    conn.close()
    assert store.search("dedupe marker text") == ["req-1"]


def test_prune_count_cap(tmp_path):
    store = make_store(tmp_path, retention_requests=2, retention_days=365)
    base = time.time()
    for i in range(5):
        store.insert(sample_record(rid="req-%d" % i, started_at=base + i))
    assert store.get("req-4") is not None
    assert store.get("req-0") is None
    assert store.list_sessions()[0]["request_count"] == 2


def test_prune_age_cap(tmp_path):
    store = make_store(tmp_path, retention_requests=100, retention_days=1)
    store.insert(sample_record(rid="old", started_at=time.time() - 2 * 86400))
    store.insert(sample_record(rid="new", started_at=time.time()))
    assert store.get("old") is None
    assert store.get("new") is not None


def test_prune_total_bytes(tmp_path):
    store = make_store(tmp_path, retention_requests=100, retention_days=365,
                       max_total_bytes=600)
    base = time.time()
    for i in range(4):
        store.insert(sample_record(rid="req-%d" % i, started_at=base + i,
                                   system_prompt="z" * 400))
    assert store.stats()["payload_bytes"] <= 600


def test_fts_search(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(rid="req-1", system_prompt="unique-marker-alpha", messages=[]))
    store.insert(sample_record(rid="req-2", system_prompt="other text", messages=[]))
    assert store.search("unique-marker-alpha") == ["req-1"]


def test_like_fallback_search(tmp_path):
    store = make_store(tmp_path, use_fts=False)
    store.insert(sample_record(rid="req-1", system_prompt="unique-marker-beta", messages=[]))
    assert store.search("unique-marker-beta") == ["req-1"]


def test_like_fallback_escapes_wildcards(tmp_path):
    store = make_store(tmp_path, use_fts=False)
    store.insert(sample_record(rid="req-1", system_prompt="plain text here"))
    # A bare percent sign is a literal character in the query, not a wildcard.
    assert store.search("%") == []
    assert store.search("plain text") == ["req-1"]


def test_like_fallback_covers_tools(tmp_path):
    store = make_store(tmp_path, use_fts=False)
    store.insert(sample_record(rid="req-1", messages=[],
                               tools=[{"name": "toolmarker_zeta", "description": "d"}]))
    assert store.search("toolmarker_zeta") == ["req-1"]


def test_clear(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record())
    store.clear()
    assert store.stats()["requests"] == 0
    assert store.list_sessions() == []


def test_list_turns(tmp_path):
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="req-1", turn_id="t1", started_at=base))
    store.insert(sample_record(rid="req-2", turn_id="t1", api_call_count=2,
                               started_at=base + 1))
    turns = store.list_turns(SESSION)
    assert [turn["api_request_id"] for turn in turns] == ["req-1", "req-2"]
    # The attempt rows carry the size counts so the UI rows show them.
    assert turns[0]["message_count"] == 2
    assert turns[0]["tool_count"] == 1
    assert turns[0]["request_char_count"] == 500
    assert turns[0]["approx_input_tokens"] == 100


def test_compaction_roundtrip(tmp_path):
    store = make_store(tmp_path, retention_days=365)
    store.insert_compaction({"session_id": SESSION, "kind": "proactive",
                             "reason": "token_threshold", "before_tokens": 100,
                             "after_tokens": 40, "messages_removed": 3,
                             "at": time.time()})
    rows = store.list_compactions(SESSION)
    assert len(rows) == 1
    assert rows[0]["kind"] == "proactive"
    assert rows[0]["before_tokens"] == 100
    assert rows[0]["messages_removed"] == 3
    assert store.list_compactions("other-session") == []


def test_compactions_match_rotated_session(tmp_path):
    """A rotated commit moves the transcript to a new session id. The event
    records both ids, and either side of the pair must match."""
    store = make_store(tmp_path, retention_days=365)
    store.insert_compaction({"session_id": "new-sid", "old_session_id": SESSION,
                             "kind": "summarize", "at": time.time()})
    assert len(store.list_compactions(SESSION)) == 1
    assert len(store.list_compactions("new-sid")) == 1
    assert store.list_compactions("unrelated") == []


def test_compaction_requires_session(tmp_path):
    store = make_store(tmp_path)
    with pytest.raises(ValueError):
        store.insert_compaction({"kind": "proactive"})


def test_compactions_pruned_by_age(tmp_path):
    store = make_store(tmp_path, retention_days=1)
    store.insert_compaction({"session_id": SESSION, "kind": "proactive",
                             "at": time.time() - 2 * 86400})
    store.insert(sample_record())  # a fresh write triggers prune
    assert store.list_compactions(SESSION) == []


def test_reader_sees_writer(tmp_path):
    path = tmp_path / "test.db"
    writer = Store(db_path=path)
    reader = Store(db_path=path)
    writer.insert(sample_record())
    assert reader.get("req-1") is not None


def test_concurrent_writer_and_reader(tmp_path):
    """A writer thread inserts while a reader polls. Neither raises."""
    store = make_store(tmp_path, retention_days=365)
    count = 30
    errors = []

    def writer():
        try:
            for i in range(count):
                store.insert(sample_record(rid="req-%d" % i,
                                           started_at=time.time() + i))
        except Exception as exc:  # pragma: no cover - failure path
            errors.append(exc)

    thread = threading.Thread(target=writer)
    thread.start()
    reads = 0
    while thread.is_alive() and reads < 500:
        store.stats()
        reads += 1
    thread.join(timeout=30)
    assert not thread.is_alive()
    assert errors == []
    assert store.stats()["requests"] == count


def test_fingerprint_changes_on_insert(tmp_path):
    store = make_store(tmp_path)
    before = store.fingerprint()
    store.insert(sample_record(started_at=time.time()))
    after = store.fingerprint()
    assert before != after
    assert after[0] == 1


def test_list_links(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(rid="req-1", child_session_id="child-1",
                               parent_session_id="parent-1",
                               child_subagent_id="sub-1", child_role="leaf"))
    store.insert(sample_record(rid="req-2"))
    links = store.list_links()
    assert len(links) == 1
    assert links[0]["child_session_id"] == "child-1"
    assert links[0]["parent_session_id"] == "parent-1"


def test_briefs_exclude_payload(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(rid="req-1", system_prompt="long prompt"))
    rows = store.briefs(["req-1", "missing"])
    assert len(rows) == 1
    assert rows[0]["api_request_id"] == "req-1"
    assert "system_prompt" not in rows[0]
    assert store.briefs([]) == []


# -- wave 13 U1: breakdown column and migration ---------------------------

def test_insert_computes_breakdown(tmp_path):
    store = make_store(tmp_path)
    prompt = ("# Project Context\nproj rules\n"
              "MEMORY (your personal notes)\nmemory text\n"
              "USER PROFILE (who the user is)\nprofile text\n")
    store.insert(sample_record(
        system_prompt=prompt,
        messages=[{"role": "user", "content": "hello"}],
        tools=[{"name": "read_file"}],
        sections=classify(prompt),
    ))
    breakdown = store.get("req-1")["breakdown"]
    assert breakdown["system_chars"] == len(prompt)
    # Sections tile the prompt: each memory section runs to the next marker,
    # so both carry the trailing newline.
    memory = (len("MEMORY (your personal notes)\nmemory text\n")
              + len("USER PROFILE (who the user is)\nprofile text\n"))
    assert breakdown["memory_chars"] == memory
    assert breakdown["prompt_other_chars"] == len(prompt) - memory
    assert breakdown["user_chars"] == 5
    assert breakdown["tools_chars"] == len(json.dumps([{"name": "read_file"}]))
    assert breakdown["assistant_chars"] == 0
    assert breakdown["tool_chars"] == 0
    assert breakdown["other_chars"] == 0


def test_breakdown_math_list_content_and_unknown_roles(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="",
        messages=[
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": ["a", "b"]},
            {"role": "tool", "content": [{"type": "text", "text": "x"}]},
            {"role": "system", "content": "sys"},
            {"content": None},
        ],
        tools=[],
        sections=[],
    ))
    breakdown = store.get("req-1")["breakdown"]
    assert breakdown["system_chars"] == 0
    assert breakdown["memory_chars"] == 0
    assert breakdown["user_chars"] == 5
    assert breakdown["assistant_chars"] == len(json.dumps(["a", "b"], separators=(",", ":")))
    assert breakdown["tool_chars"] == len(json.dumps([{"type": "text", "text": "x"}], separators=(",", ":")))
    assert breakdown["other_chars"] == 3


PRE_WAVE13_REQUEST_COLUMNS = ", ".join(
    column for column in REQUEST_COLUMNS if not column.startswith("breakdown"))


def make_legacy_db(path):
    """A requests table as stored before wave 13: no breakdown column."""
    conn = sqlite3.connect(path)
    with conn:
        conn.execute("CREATE TABLE requests (%s)" % PRE_WAVE13_REQUEST_COLUMNS)
        conn.execute(
            "INSERT INTO requests (api_request_id, session_id, started_at, "
            "system_prompt, messages, tools, sections) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("legacy-1", SESSION, time.time(), "# Project Context\nrules",
             json.dumps([{"role": "user", "content": "hello"}]),
             json.dumps([]), "[]"))
    conn.close()


def test_init_migrates_breakdown_column(tmp_path):
    """The injected connection migrates an old database. The writer owns it."""
    path = tmp_path / "legacy.db"
    make_legacy_db(path)
    connection = sqlite3.connect(path)
    try:
        store = Store(db_path=path, connection=connection)
        columns = [row[1] for row in connection.execute(
            "PRAGMA table_info(requests)")]
        assert "breakdown" in columns
        assert store.stats()["requests"] == 1
    finally:
        connection.close()


def test_reader_store_never_migrates(tmp_path):
    """The backend reader opens by db_path only and never writes."""
    path = tmp_path / "legacy.db"
    make_legacy_db(path)
    store = Store(db_path=path)
    check = sqlite3.connect(path)
    try:
        columns = [row[1] for row in check.execute(
            "PRAGMA table_info(requests)")]
    finally:
        check.close()
    assert "breakdown" not in columns


# -- wave 13 U1: writer-only backfill -------------------------------------

def test_backfill_fills_null_rows(tmp_path):
    path = tmp_path / "backfill.db"
    connection = sqlite3.connect(path)
    try:
        store = Store(db_path=path, connection=connection)
        store.insert(sample_record())
        with connection:
            connection.execute("UPDATE requests SET breakdown = NULL")
        assert store.backfill_breakdown() == 1
        breakdown = store.get("req-1")["breakdown"]
        assert breakdown["system_chars"] == len("# Project Context\nrules")
        assert breakdown["memory_chars"] == 0
        assert breakdown["user_chars"] == 5
        assert breakdown["tools_chars"] == len(json.dumps(
            [{"name": "read_file", "description": "read a file"}]))
    finally:
        connection.close()


def test_backfill_idempotent(tmp_path):
    path = tmp_path / "backfill.db"
    connection = sqlite3.connect(path)
    try:
        store = Store(db_path=path, connection=connection)
        store.insert(sample_record())
        with connection:
            connection.execute("UPDATE requests SET breakdown = NULL")
        assert store.backfill_breakdown() == 1
        assert store.backfill_breakdown() == 0
        assert store.backfill_breakdown() == 0
    finally:
        connection.close()


def test_backfill_noop_without_injected_connection(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record())
    conn = sqlite3.connect(store.db_path)
    with conn:
        conn.execute("UPDATE requests SET breakdown = NULL")
    conn.close()
    assert store.backfill_breakdown() == 0
    conn = sqlite3.connect(store.db_path)
    try:
        value = conn.execute(
            "SELECT breakdown FROM requests WHERE api_request_id = 'req-1'"
        ).fetchone()[0]
    finally:
        conn.close()
    assert value is None


# -- wave 13 U1: turn row additions ----------------------------------------

def test_list_turns_carries_aux_usage_breakdown(tmp_path):
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="req-1", started_at=base,
                               usage={"prompt_tokens": 4321, "output_tokens": 120}))
    store.insert(sample_record(rid="aux-1", started_at=base + 1,
                               aux_task="compression"))
    turns = store.list_turns(SESSION)
    assert [turn["api_request_id"] for turn in turns] == ["req-1", "aux-1"]
    assert turns[0]["aux_task"] is None
    assert turns[0]["usage"] == {"prompt_tokens": 4321, "output_tokens": 120}
    assert turns[0]["breakdown"]["user_chars"] == 5
    assert turns[1]["aux_task"] == "compression"
    # Null stays null: the aux row carries no usage merge yet.
    assert turns[1]["usage"] is None


def test_list_turns_legacy_db_breakdown_null(tmp_path):
    """A pre-migration database reads breakdown null instead of failing."""
    path = tmp_path / "legacy.db"
    make_legacy_db(path)
    store = Store(db_path=path)
    turns = store.list_turns(SESSION)
    assert len(turns) == 1
    assert turns[0]["api_request_id"] == "legacy-1"
    assert turns[0]["aux_task"] is None
    assert turns[0]["usage"] is None
    assert turns[0]["breakdown"] is None


# -- wave 13 U1: compaction links ------------------------------------------

def test_compaction_links_rotation_pair(tmp_path):
    """A rotated pair: before links into the old session, after into the new."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="old-1", session_id="old-sid", started_at=base))
    store.insert(sample_record(rid="old-2", session_id="old-sid", started_at=base + 1))
    store.insert(sample_record(rid="new-1", session_id="new-sid", started_at=base + 3))
    store.insert(sample_record(rid="new-2", session_id="new-sid", started_at=base + 4))
    store.insert_compaction({"session_id": "new-sid", "old_session_id": "old-sid",
                             "kind": "summarize", "at": base + 2})
    row = store.list_compactions("new-sid")[0]
    assert row["before"] == {"api_request_id": "old-2", "session_id": "old-sid",
                             "index": 2}
    assert row["after"] == {"api_request_id": "new-1", "session_id": "new-sid",
                            "index": 1}
    assert row["compression"] is None


def test_compaction_link_empty_session_compression_row(tmp_path):
    """Live compression rows carry the empty session id. The empty id qualifies."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="aux-comp", session_id="",
                               aux_task="compression", started_at=base + 1))
    store.insert(sample_record(rid="main-1", session_id=SESSION, started_at=base))
    store.insert_compaction({"session_id": SESSION, "old_session_id": "",
                             "kind": "summarize", "at": base + 2})
    row = store.list_compactions(SESSION)[0]
    assert row["compression"] == {"api_request_id": "aux-comp", "session_id": "",
                                  "index": 1}
    assert row["before"]["api_request_id"] == "main-1"
    # The aux row never matches a before link.
    assert row["after"] is None


def test_compaction_link_index_counts_aux_rows(tmp_path):
    """The index counts all requests of the session, aux rows included."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="main-1", session_id=SESSION, started_at=base))
    store.insert(sample_record(rid="aux-1", session_id=SESSION,
                               aux_task="compression", started_at=base + 1))
    store.insert(sample_record(rid="main-2", session_id=SESSION, started_at=base + 2))
    store.insert_compaction({"session_id": SESSION, "old_session_id": "",
                             "at": base + 3})
    row = store.list_compactions(SESSION)[0]
    assert row["before"]["api_request_id"] == "main-2"
    assert row["before"]["index"] == 3
    assert row["compression"]["api_request_id"] == "aux-1"


def test_compaction_links_null_when_no_requests(tmp_path):
    store = make_store(tmp_path, retention_days=365)
    store.insert_compaction({"session_id": SESSION, "old_session_id": "",
                             "at": time.time()})
    row = store.list_compactions(SESSION)[0]
    assert row["before"] is None
    assert row["after"] is None
    assert row["compression"] is None


# -- wave 13 U1 task 5: the full legacy path --------------------------------

def test_migrated_legacy_row_backfills(tmp_path):
    """Init migrates the old database, then the backfill fills the old row."""
    path = tmp_path / "legacy.db"
    make_legacy_db(path)
    connection = sqlite3.connect(path)
    try:
        store = Store(db_path=path, connection=connection)
        assert store.backfill_breakdown() == 1
        breakdown = store.get("legacy-1")["breakdown"]
        assert breakdown["system_chars"] == len("# Project Context\nrules")
        assert breakdown["memory_chars"] == 0
        assert breakdown["user_chars"] == 5
        assert breakdown["tools_chars"] == len("[]")
        assert breakdown["other_chars"] == 0
    finally:
        connection.close()


# -- wave 17: ordered per-message breakdown sequence -------------------------

def test_sequence_system_first_message_no_duplicate(tmp_path):
    """The system prompt stored as messages[0] yields exactly one entry."""
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="sys prompt",
        messages=[{"role": "system", "content": "sys prompt"},
                  {"role": "user", "content": "hello"}],
        tools=[],
        sections=[],
    ))
    sequence = store.get("req-1")["breakdown"]["sequence"]
    assert sequence[0] == {"role": "system", "chars": len("sys prompt")}
    assert [entry["role"] for entry in sequence].count("system") == 1
    assert len(sequence) == 2


def test_sequence_prepends_system_when_first_message_not_system(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="sys prompt",
        messages=[{"role": "user", "content": "hello"}],
        tools=[],
        sections=[],
    ))
    sequence = store.get("req-1")["breakdown"]["sequence"]
    assert sequence[0] == {"role": "system", "chars": len("sys prompt")}
    assert sequence[1] == {"role": "user", "chars": 5}


def test_derive_breakdown_empty_messages_prepends_system():
    breakdown = _derive_breakdown("sys", [], [], [])
    assert breakdown["system_chars"] == 3
    assert breakdown["sequence"] == [{"role": "system", "chars": 3}]


def test_sequence_multi_role_order_and_chars(tmp_path):
    store = make_store(tmp_path)
    messages = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "u1"},
        {"role": "assistant", "content": ["a", "b"]},
        {"role": "tool", "content": {"type": "text", "text": "x"}},
        {"role": "tool", "content": None},
        {"role": "assistant", "content": "done"},
        {"role": "user", "content": "u2"},
    ]
    store.insert(sample_record(system_prompt="", messages=messages,
                               tools=[], sections=[]))
    breakdown = store.get("req-1")["breakdown"]
    assert breakdown["sequence"] == [
        {"role": "system", "chars": _content_chars("sys")},
        {"role": "user", "chars": _content_chars("u1")},
        {"role": "assistant", "chars": _content_chars(["a", "b"])},
        {"role": "tool",
         "chars": _content_chars({"type": "text", "text": "x"})},
        {"role": "tool", "chars": _content_chars(None)},
        {"role": "assistant", "chars": _content_chars("done")},
        {"role": "user", "chars": _content_chars("u2")},
    ]


def test_sequence_non_dict_message_is_other(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="",
        messages=[{"role": "user", "content": "hi"}, "raw-string", 42],
        tools=[],
        sections=[],
    ))
    sequence = store.get("req-1")["breakdown"]["sequence"]
    assert sequence[1] == {"role": "other",
                           "chars": _content_chars("raw-string")}
    assert sequence[2] == {"role": "other", "chars": _content_chars(42)}


def test_sequence_dict_without_string_role_is_other(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="",
        messages=[{"content": "x"}, {"role": 42, "content": "y"}],
        tools=[],
        sections=[],
    ))
    sequence = store.get("req-1")["breakdown"]["sequence"]
    assert sequence == [{"role": "other", "chars": 1},
                        {"role": "other", "chars": 1}]


def test_sequence_additive_aggregate_keys_unchanged(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record())
    breakdown = store.get("req-1")["breakdown"]
    prompt = "# Project Context\nrules"
    assert set(breakdown) == {
        "system_chars", "memory_chars", "prompt_other_chars", "tools_chars",
        "user_chars", "assistant_chars", "tool_chars", "other_chars",
        "sequence",
    }
    assert breakdown["system_chars"] == len(prompt)
    assert breakdown["memory_chars"] == 0
    assert breakdown["prompt_other_chars"] == len(prompt)
    assert breakdown["user_chars"] == 5
    assert breakdown["assistant_chars"] == 0
    assert breakdown["tool_chars"] == 0
    assert breakdown["other_chars"] == 0
    assert breakdown["tools_chars"] == len(json.dumps(
        [{"name": "read_file", "description": "read a file"}]))


def test_sequence_survives_json_round_trip(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="sys prompt",
        messages=[{"role": "system", "content": "sys prompt"},
                  {"role": "user", "content": "hello"}],
        tools=[],
        sections=[],
    ))
    conn = sqlite3.connect(store.db_path)
    try:
        raw = conn.execute(
            "SELECT breakdown FROM requests WHERE api_request_id = 'req-1'"
        ).fetchone()[0]
    finally:
        conn.close()
    parsed = _load_json(raw)
    assert parsed["sequence"] == [
        {"role": "system", "chars": len("sys prompt")},
        {"role": "user", "chars": 5},
    ]
    # Every sequence value is a JSON primitive: int chars, str role.
    assert json.loads(raw) == parsed
    for entry in parsed["sequence"]:
        assert isinstance(entry["role"], str)
        assert isinstance(entry["chars"], int)


def test_list_turns_carries_sequence(tmp_path):
    store = make_store(tmp_path)
    store.insert(sample_record(
        system_prompt="sys prompt",
        messages=[{"role": "system", "content": "sys prompt"},
                  {"role": "user", "content": "hello"}],
        tools=[],
        sections=[],
    ))
    turns = store.list_turns(SESSION)
    sequence = turns[0]["breakdown"]["sequence"]
    assert sequence == [{"role": "system", "chars": len("sys prompt")},
                        {"role": "user", "chars": 5}]


# -- wave 18: session index enrichment ---------------------------------------

def test_session_index_unlinked_session(tmp_path):
    """No links and no compactions: null child fields, empty children,
    lineage of self. list_sessions stays available for existing callers."""
    store = make_store(tmp_path)
    store.insert(sample_record())
    rows = store.session_index()
    assert len(rows) == 1
    row = rows[0]
    assert row["session_id"] == SESSION
    assert row["request_count"] == 1
    assert row["parent_session_id"] is None
    assert row["child_subagent_id"] is None
    assert row["child_role"] is None
    assert row["children"] == []
    assert row["lineage"] == [SESSION]
    assert store.list_sessions()[0]["session_id"] == SESSION


def test_session_index_parent_and_children(tmp_path):
    """A parent with two children: children lists both ids, each child
    carries the parent id, subagent id, and role, and the parent itself
    has a null parent."""
    store = make_store(tmp_path)
    store.insert(sample_record(rid="req-p", session_id="parent-sid"))
    store.insert(sample_record(rid="req-c1", session_id="child-1",
                               parent_session_id="parent-sid",
                               child_session_id="child-1",
                               child_subagent_id="sa-0", child_role="leaf"))
    store.insert(sample_record(rid="req-c2", session_id="child-2",
                               parent_session_id="parent-sid",
                               child_session_id="child-2",
                               child_subagent_id="sa-1", child_role="leaf"))
    rows = {row["session_id"]: row for row in store.session_index()}
    parent = rows["parent-sid"]
    assert parent["parent_session_id"] is None
    assert parent["child_subagent_id"] is None
    assert parent["child_role"] is None
    assert parent["children"] == ["child-1", "child-2"]
    child = rows["child-1"]
    assert child["parent_session_id"] == "parent-sid"
    assert child["child_subagent_id"] == "sa-0"
    assert child["child_role"] == "leaf"
    assert child["children"] == []
    assert rows["child-2"]["parent_session_id"] == "parent-sid"
    assert rows["child-2"]["child_subagent_id"] == "sa-1"


def test_session_index_compaction_chain(tmp_path):
    """Three sessions in one compaction chain share the same three-element
    lineage, ordered by first_seen oldest first."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="r1", session_id="old-a", started_at=base))
    store.insert(sample_record(rid="r2", session_id="old-b",
                               started_at=base + 1))
    store.insert(sample_record(rid="r3", session_id="old-c",
                               started_at=base + 2))
    store.insert_compaction({"session_id": "old-b", "old_session_id": "old-a",
                             "at": base + 1})
    store.insert_compaction({"session_id": "old-c", "old_session_id": "old-b",
                             "at": base + 2})
    rows = {row["session_id"]: row for row in store.session_index()}
    chain = ["old-a", "old-b", "old-c"]
    for sid in chain:
        assert rows[sid]["lineage"] == chain


def test_session_index_lineage_self_when_unlinked(tmp_path):
    """A session in no compaction row keeps lineage [self] next to a
    grouped pair."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="r1", session_id="linked-a",
                               started_at=base))
    store.insert(sample_record(rid="r2", session_id="linked-b",
                               started_at=base + 1))
    store.insert(sample_record(rid="r3", session_id="loner",
                               started_at=base + 2))
    store.insert_compaction({"session_id": "linked-b", "old_session_id": "linked-a",
                             "at": base})
    rows = {row["session_id"]: row for row in store.session_index()}
    assert rows["loner"]["lineage"] == ["loner"]
    assert rows["linked-a"]["lineage"] == ["linked-a", "linked-b"]
    assert rows["linked-b"]["lineage"] == ["linked-a", "linked-b"]


def test_session_index_empty_session_id_excluded(tmp_path):
    """The empty session id never joins a lineage group and never appears
    in any lineage, including the aux row of its own."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="r1", session_id="keep-a", started_at=base))
    store.insert(sample_record(rid="aux", session_id="",
                               aux_task="compression", started_at=base + 1))
    store.insert_compaction({"session_id": "keep-a", "old_session_id": "",
                             "at": base})
    rows = {row["session_id"]: row for row in store.session_index()}
    assert rows["keep-a"]["lineage"] == ["keep-a"]
    assert rows[""]["lineage"] == []
    for row in rows.values():
        assert "" not in row["lineage"]


def test_session_index_lineage_member_missing_from_sessions(tmp_path):
    """A lineage member missing from the sessions table orders by
    MIN(started_at) from requests."""
    store = make_store(tmp_path, retention_days=365)
    base = time.time()
    store.insert(sample_record(rid="r1", session_id="ghost", started_at=base))
    store.insert(sample_record(rid="r2", session_id="real",
                               started_at=base + 5))
    conn = sqlite3.connect(store.db_path)
    with conn:
        conn.execute("DELETE FROM sessions WHERE session_id = 'ghost'")
    conn.close()
    store.insert_compaction({"session_id": "real", "old_session_id": "ghost",
                             "at": base})
    rows = {row["session_id"]: row for row in store.session_index()}
    assert rows["real"]["lineage"] == ["ghost", "real"]


def test_update_rejects_non_updatable_fields(tmp_path):
    """update() only touches UPDATABLE_FIELDS; other columns stay put."""
    store = make_store(tmp_path)
    store.insert(sample_record())
    original = store.get("req-1")["system_prompt"]
    assert store.update("req-1", system_prompt="hijacked") is False
    assert store.get("req-1")["system_prompt"] == original
    assert store.update("req-1", status="ok") is True
    assert store.get("req-1")["status"] == "ok"


def test_session_index_empty_db(tmp_path):
    """Read helpers return empty lists on a fresh database."""
    store = make_store(tmp_path)
    assert store.session_index() == []
    assert store.list_sessions() == []
    assert store.list_links() == []
