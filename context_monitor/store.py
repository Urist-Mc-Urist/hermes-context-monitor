"""SQLite ring: write, read, prune, query.

WAL mode, one writer thread, short-lived reader connections. The writer
connection can be injected (plugin_db); readers open their own to db_path.
Retention prunes on write: count cap, age cap, total-bytes cap.
"""

import json
import logging
import os
import sqlite3
import time

logger = logging.getLogger("hermes.context_monitor")

SCHEMA_VERSION = 1

DAY_SECONDS = 86400

REQUEST_COLUMNS = (
    "api_request_id TEXT PRIMARY KEY",
    "session_id TEXT",
    "turn_id TEXT",
    "task_id TEXT",
    "api_call_count INTEGER",
    "retry_count INTEGER",
    "platform TEXT",
    "model TEXT",
    "provider TEXT",
    "base_url TEXT",
    "api_mode TEXT",
    "message_count INTEGER",
    "tool_count INTEGER",
    "approx_input_tokens INTEGER",
    "request_char_count INTEGER",
    "max_tokens INTEGER",
    "started_at REAL",
    "ended_at REAL",
    "duration_ms INTEGER",
    "status TEXT",
    "finish_reason TEXT",
    "usage TEXT",
    "error TEXT",
    "system_prompt TEXT",
    "messages TEXT",
    "tools TEXT",
    "body TEXT",
    "sections TEXT",
    "breakdown TEXT",
    "aux_task TEXT",
    "parent_session_id TEXT",
    "child_session_id TEXT",
    "child_subagent_id TEXT",
    "child_role TEXT",
    "truncated INTEGER DEFAULT 0",
    "stored_payload_bytes INTEGER",
)

UPDATABLE_FIELDS = (
    "status", "finish_reason", "usage", "error", "ended_at", "duration_ms",
)


def _byte_prefix(text, budget):
    """Largest prefix of text whose UTF-8 encoding fits budget bytes."""
    if budget <= 0:
        return ""
    if len(text.encode("utf-8")) <= budget:
        return text
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if len(text[:mid].encode("utf-8")) <= budget:
            low = mid
        else:
            high = mid - 1
    return text[:low]


def _largest_fit(messages, payload, size, sections_len, cap):
    """Most recent message count that fits the cap with an empty prompt.

    The probe empties system_prompt and reserves the sections column plus
    the truncation suffix, so the caller can always finish the trim.
    """
    suffix = len("\n[truncated]".encode("utf-8"))
    probe = dict(payload)
    probe["system_prompt"] = ""
    low, high = 0, len(messages)
    while low < high:
        mid = (low + high + 1) // 2
        probe["messages"] = messages[len(messages) - mid:]
        if size(probe) + sections_len + suffix <= cap:
            low = mid
        else:
            high = mid - 1
    return low


def _content_chars(content):
    """Content char count, mirroring the UI message counter.

    Strings count len. Null counts zero. List or dict content counts
    len(json.dumps(value)).
    """
    if isinstance(content, str):
        return len(content)
    if content is None:
        return 0
    return len(json.dumps(content, separators=(",", ":")))


def _load_json(value):
    """Parse a stored JSON column. Null and malformed stay null."""
    if not isinstance(value, str):
        return None
    try:
        return json.loads(value)
    except ValueError:
        return None


MEMORY_LABELS = ("memory", "user profile")


def _section_chars(section):
    if not isinstance(section, dict):
        return 0
    start = section.get("start")
    end = section.get("end")
    if isinstance(start, (int, float)) and isinstance(end, (int, float)):
        return max(0, int(end) - int(start))
    return 0


def _derive_breakdown(system_prompt, messages, tools, sections):
    """Per-request content char counts for the UI breakdown bar.

    The frozen rule lives in docs/PLAN.md, wave 13. Sections come from the
    stored sections column, so insert and the one-shot backfill agree.
    Wave 17 adds the ordered sequence: one {role, chars} entry per stored
    message, in stored order. When a system prompt exists but the message
    list does not start with a system message, a system entry is prepended
    once, so the prompt is never double counted.
    """
    system_chars = len(system_prompt or "")
    memory_chars = sum(_section_chars(section) for section in sections or []
                       if isinstance(section, dict)
                       and section.get("label") in MEMORY_LABELS)
    role_keys = {"user": "user_chars", "assistant": "assistant_chars",
                 "tool": "tool_chars"}
    counts = {"user_chars": 0, "assistant_chars": 0, "tool_chars": 0,
              "other_chars": 0}
    sequence = []
    for message in messages or []:
        if isinstance(message, dict):
            key = role_keys.get(message.get("role"), "other_chars")
            content = message.get("content")
            role = message.get("role")
            if not isinstance(role, str):
                role = "other"
        else:
            key = "other_chars"
            content = message
            role = "other"
        chars = _content_chars(content)
        counts[key] += chars
        sequence.append({"role": role, "chars": chars})
    first_is_system = (bool(messages) and isinstance(messages[0], dict)
                       and messages[0].get("role") == "system")
    if system_chars > 0 and not first_is_system:
        sequence.insert(0, {"role": "system", "chars": system_chars})
    return {
        "system_chars": system_chars,
        "memory_chars": memory_chars,
        "prompt_other_chars": system_chars - memory_chars,
        "tools_chars": len(json.dumps(tools if tools is not None else [])),
        "user_chars": counts["user_chars"],
        "assistant_chars": counts["assistant_chars"],
        "tool_chars": counts["tool_chars"],
        "other_chars": counts["other_chars"],
        "sequence": sequence,
    }


class Store:
    """One request record per API attempt, with a sessions index."""

    def __init__(self, db_path=None, connection=None, *, retention_requests=500,
                 retention_days=7, max_request_bytes=1048576, max_total_bytes=524288000,
                 use_fts=True, busy_timeout_ms=5000):
        self.db_path = str(db_path) if db_path else None
        self._connection = connection
        self.retention_requests = max(1, int(retention_requests))
        self.retention_days = max(1, int(retention_days))
        self.max_request_bytes = max(1, int(max_request_bytes))
        self.max_total_bytes = max(1, int(max_total_bytes))
        self.busy_timeout_ms = max(0, int(busy_timeout_ms))
        self._use_fts = bool(use_fts) and self.db_path is not None
        self._fts_active = False
        self.init()

    # -- connections -------------------------------------------------------

    def _writer(self):
        if self._connection is not None:
            self._connection.execute("PRAGMA busy_timeout = %d" % self.busy_timeout_ms)
            return self._connection
        conn = sqlite3.connect(self.db_path, timeout=self.busy_timeout_ms / 1000.0)
        conn.execute("PRAGMA busy_timeout = %d" % self.busy_timeout_ms)
        conn.row_factory = sqlite3.Row
        return conn

    def _reader(self):
        conn = sqlite3.connect(self.db_path, timeout=self.busy_timeout_ms / 1000.0)
        conn.execute("PRAGMA busy_timeout = %d" % self.busy_timeout_ms)
        conn.row_factory = sqlite3.Row
        return conn

    # -- schema ------------------------------------------------------------

    def init(self):
        conn = self._writer()
        with conn:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS requests (%s)" % ", ".join(REQUEST_COLUMNS))
            if self._connection is not None:
                # Migration is a write. Only the injected writer connection
                # runs it, so the dashboard backend reader never writes.
                self._migrate_breakdown(conn)
            conn.execute(
                "CREATE TABLE IF NOT EXISTS sessions ("
                "session_id TEXT PRIMARY KEY, request_count INTEGER DEFAULT 0, "
                "first_seen REAL, last_activity REAL)")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_requests_session_turn "
                "ON requests (session_id, turn_id)")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_requests_started ON requests (started_at)")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS compactions ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, "
                "old_session_id TEXT, kind TEXT, reason TEXT, "
                "before_tokens INTEGER, after_tokens INTEGER, messages_removed INTEGER, "
                "at REAL NOT NULL)")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_compactions_session "
                "ON compactions (session_id, at)")
            if self._use_fts:
                try:
                    conn.execute(
                        "CREATE VIRTUAL TABLE IF NOT EXISTS requests_fts "
                        "USING fts5(api_request_id UNINDEXED, content_text)")
                    self._fts_active = True
                except sqlite3.OperationalError:
                    self._fts_active = False
            else:
                self._fts_active = False
        self._harden_permissions()

    def _harden_permissions(self):
        """Tighten the db file to owner-only read/write.

        The store holds conversation content, so on a multi-user host the file
        should not be world-readable. Best-effort: a read-only mount or a path
        that does not exist must not break init.
        """
        if not self.db_path:
            return
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            logger.debug("context monitor: db chmod failed", exc_info=True)

    def _migrate_breakdown(self, conn):
        """Add the breakdown column to a pre-wave-13 requests table.

        The PRAGMA check skips fresh and already-migrated databases. A
        duplicate-column OperationalError means another writer raced the
        ALTER; every other error propagates.
        """
        columns = [row[1] for row in conn.execute(
            "PRAGMA table_info(requests)").fetchall()]
        if "breakdown" in columns:
            return
        try:
            conn.execute("ALTER TABLE requests ADD COLUMN breakdown TEXT")
        except sqlite3.OperationalError as exc:
            if "duplicate column" not in str(exc).lower():
                raise

    # -- writes ------------------------------------------------------------

    def insert(self, record):
        """Store one record. Enforces the per-request cap, prunes after write."""
        rid = record.get("api_request_id") or ""
        if not rid:
            raise ValueError("record without api_request_id")
        payload = {
            "system_prompt": record.get("system_prompt") or "",
            "messages": record.get("messages") or [],
            "tools": record.get("tools") or [],
            "body": record.get("body"),
        }
        sections_value = record.get("sections") or []
        sections = json.dumps(sections_value)
        payload, truncated = self._fit_payload(payload, len(sections.encode("utf-8")))
        system_prompt = payload.get("system_prompt") or ""
        encoded = {key: json.dumps(value) for key, value in payload.items()
                   if key != "system_prompt"}
        breakdown = _derive_breakdown(
            system_prompt,
            payload.get("messages") or [],
            payload.get("tools") or [],
            sections_value,
        )
        payload_bytes = (len(system_prompt.encode("utf-8"))
                         + sum(len(value.encode("utf-8")) for value in encoded.values())
                         + len(sections.encode("utf-8")))
        values_by_column = {
            "api_request_id": rid,
            "session_id": record.get("session_id") or "",
            "turn_id": record.get("turn_id") or "",
            "task_id": record.get("task_id") or "",
            "api_call_count": record.get("api_call_count"),
            "retry_count": record.get("retry_count"),
            "platform": record.get("platform") or "",
            "model": record.get("model") or "",
            "provider": record.get("provider") or "",
            "base_url": record.get("base_url") or "",
            "api_mode": record.get("api_mode") or "",
            "message_count": record.get("message_count"),
            "tool_count": record.get("tool_count"),
            "approx_input_tokens": record.get("approx_input_tokens"),
            "request_char_count": record.get("request_char_count"),
            "max_tokens": record.get("max_tokens"),
            "started_at": record.get("started_at"),
            "ended_at": record.get("ended_at"),
            "duration_ms": record.get("duration_ms"),
            "status": record.get("status") or "pending",
            "finish_reason": record.get("finish_reason"),
            "usage": json.dumps(record["usage"]) if record.get("usage") is not None else None,
            "error": json.dumps(record["error"]) if record.get("error") is not None else None,
            "system_prompt": system_prompt,
            "messages": encoded["messages"],
            "tools": encoded["tools"],
            "body": encoded["body"],
            "sections": sections,
            "breakdown": json.dumps(breakdown),
            "aux_task": record.get("aux_task"),
            "parent_session_id": record.get("parent_session_id"),
            "child_session_id": record.get("child_session_id"),
            "child_subagent_id": record.get("child_subagent_id"),
            "child_role": record.get("child_role"),
            "truncated": 1 if truncated else 0,
            "stored_payload_bytes": payload_bytes,
        }
        columns = [name.split(" ")[0] for name in REQUEST_COLUMNS]
        values = tuple(values_by_column[col] for col in columns)
        conn = self._writer()
        with conn:
            conn.execute(
                "INSERT OR REPLACE INTO requests (%s) VALUES (%s)"
                % (", ".join(columns), ", ".join("?" for _ in columns)),
                values)
            self._rebuild_sessions(conn)
            if self._fts_active:
                # api_request_id is UNINDEXED, so REPLACE never fires. A
                # retry re-fires the hook with the same id: delete first.
                conn.execute(
                    "DELETE FROM requests_fts WHERE api_request_id = ?", (rid,))
                conn.execute(
                    "INSERT OR REPLACE INTO requests_fts (api_request_id, content_text) VALUES (?, ?)",
                    (rid, self._searchable_text(record, payload)))
        self.prune()
        return rid

    def update(self, api_request_id, **fields):
        """Merge outcome fields (usage, status, timing) into one record."""
        allowed = {name: fields[name] for name in UPDATABLE_FIELDS if name in fields}
        if not allowed:
            return False
        sets = []
        values = []
        for name, value in allowed.items():
            sets.append("%s = ?" % name)
            if name in ("usage", "error") and value is not None and not isinstance(value, str):
                value = json.dumps(value)
            values.append(value)
        values.append(api_request_id)
        conn = self._writer()
        with conn:
            cursor = conn.execute(
                "UPDATE requests SET %s WHERE api_request_id = ?" % ", ".join(sets),
                values)
            return cursor.rowcount > 0

    def backfill_breakdown(self):
        """Fill breakdown for rows stored before wave 13. Writer path only.

        The injected connection guards the write: a reader store opens by
        db_path and returns 0 without touching the database. Rows already
        carrying a breakdown are skipped, so the call is idempotent. The
        worker runs it once at start; rows null after migration parse and
        derive like the insert path.
        """
        if self._connection is None:
            return 0
        started = time.time()
        conn = self._writer()
        rows = conn.execute(
            "SELECT api_request_id, system_prompt, messages, tools, sections "
            "FROM requests WHERE breakdown IS NULL").fetchall()
        filled = 0
        with conn:
            for row in rows:
                breakdown = _derive_breakdown(
                    row[1] or "",
                    _load_json(row[2]) or [],
                    _load_json(row[3]) or [],
                    _load_json(row[4]) or [],
                )
                conn.execute(
                    "UPDATE requests SET breakdown = ? WHERE api_request_id = ?",
                    (json.dumps(breakdown), row[0]))
                filled += 1
        logger.info("context monitor: breakdown backfill filled %d rows in %.3fs",
                    filled, time.time() - started)
        return filled

    def insert_compaction(self, record):
        """Store one compaction event. The payload is numbers and enum-shaped
        strings only: the host hook carries no transcript content."""
        sid = record.get("session_id") or ""
        if not sid:
            raise ValueError("compaction without session_id")
        conn = self._writer()
        with conn:
            conn.execute(
                "INSERT INTO compactions (session_id, old_session_id, kind, reason, "
                "before_tokens, after_tokens, messages_removed, at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (sid, record.get("old_session_id"), record.get("kind"),
                 record.get("reason"), record.get("before_tokens"),
                 record.get("after_tokens"), record.get("messages_removed"),
                 record.get("at") or time.time()))
        return None

    def _fit_payload(self, payload, sections_len=0):
        """Enforce the per-request byte cap. Drops body, then tools, then trims.

        system_prompt counts as raw text, the other groups count as JSON.
        All sizes measure UTF-8 bytes, so non-ASCII content cannot smuggle
        real disk use past the cap. sections_len reserves room for the
        sections column so the stored total never exceeds the cap.
        """
        def size(items):
            total = len((items.get("system_prompt") or "").encode("utf-8"))
            for key, value in items.items():
                if key != "system_prompt":
                    total += len(json.dumps(value).encode("utf-8"))
            return total

        payload = dict(payload)
        if size(payload) + sections_len <= self.max_request_bytes:
            return payload, False
        payload["body"] = None
        if size(payload) + sections_len <= self.max_request_bytes:
            return payload, True
        payload["tools"] = []
        if size(payload) + sections_len <= self.max_request_bytes:
            return payload, True
        # Keep the newest messages that fit, then trim the prompt to the rest.
        messages = payload.get("messages") or []
        keep = _largest_fit(messages, payload, size, sections_len,
                            self.max_request_bytes)
        payload["messages"] = messages[len(messages) - keep:]
        others = {key: value for key, value in payload.items()
                  if key != "system_prompt"}
        budget = (self.max_request_bytes - size(others)
                  - len("\n[truncated]".encode("utf-8")) - sections_len)
        payload["system_prompt"] = (
            _byte_prefix(payload.get("system_prompt") or "", budget)
            + "\n[truncated]")
        return payload, True

    def _searchable_text(self, record, payload):
        parts = [payload.get("system_prompt") or ""]
        messages = payload.get("messages") or []
        parts.append(json.dumps(messages))
        tools = payload.get("tools") or []
        parts.append(json.dumps(tools))
        return "\n".join(parts)

    def _rebuild_sessions(self, conn):
        conn.execute("DELETE FROM sessions")
        conn.execute(
            "INSERT INTO sessions (session_id, request_count, first_seen, last_activity) "
            "SELECT session_id, COUNT(*), MIN(started_at), MAX(started_at) "
            "FROM requests GROUP BY session_id")

    # -- retention ---------------------------------------------------------

    def prune(self):
        """Enforce count, age, and total-bytes caps. Called on every write."""
        conn = self._writer()
        with conn:
            conn.execute(
                "DELETE FROM requests WHERE api_request_id NOT IN ("
                "SELECT api_request_id FROM requests ORDER BY started_at DESC LIMIT ?)",
                (self.retention_requests,))
            cutoff = time.time() - self.retention_days * DAY_SECONDS
            conn.execute("DELETE FROM requests WHERE started_at < ?", (cutoff,))
            conn.execute("DELETE FROM compactions WHERE at < ?", (cutoff,))
            self._prune_total(conn)
            self._rebuild_sessions(conn)
            if self._fts_active:
                conn.execute(
                    "DELETE FROM requests_fts WHERE api_request_id NOT IN "
                    "(SELECT api_request_id FROM requests)")

    def _prune_total(self, conn):
        row = conn.execute(
            "SELECT COALESCE(SUM(stored_payload_bytes), 0) FROM requests").fetchone()
        total = row[0] or 0
        while total > self.max_total_bytes:
            rows = conn.execute(
                "SELECT api_request_id, stored_payload_bytes FROM requests "
                "ORDER BY started_at ASC LIMIT 100").fetchall()
            if not rows:
                break
            ids = [row[0] for row in rows]
            placeholders = ", ".join("?" for _ in ids)
            if self._fts_active:
                conn.execute(
                    "DELETE FROM requests_fts WHERE api_request_id IN (%s)" % placeholders,
                    ids)
            conn.execute(
                "DELETE FROM requests WHERE api_request_id IN (%s)" % placeholders, ids)
            for row in rows:
                total -= row[1] or 0

    def clear(self):
        """Wipe stored data. User gesture only, enforced at the API layer."""
        conn = self._writer()
        with conn:
            conn.execute("DELETE FROM requests")
            conn.execute("DELETE FROM sessions")
            conn.execute("DELETE FROM compactions")
            if self._fts_active:
                conn.execute("DELETE FROM requests_fts")
        # The DELETEs are a logical wipe; the freed pages stay in the file
        # until VACUUM reclaims them. VACUUM cannot run inside a transaction,
        # so it runs after the block. Best-effort.
        try:
            conn.execute("VACUUM")
        except sqlite3.OperationalError:
            logger.debug("context monitor: VACUUM after clear failed",
                         exc_info=True)

    # -- reads -------------------------------------------------------------

    def get(self, api_request_id):
        conn = self._reader()
        try:
            row = conn.execute(
                "SELECT * FROM requests WHERE api_request_id = ?",
                (api_request_id,)).fetchone()
            if row is None:
                return None
            record = dict(row)
            for key in ("usage", "error", "sections", "breakdown",
                        "messages", "tools", "body"):
                record[key] = _load_json(record.get(key))
            return record
        finally:
            conn.close()

    def list_sessions(self):
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT * FROM sessions ORDER BY last_activity DESC").fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

    def session_index(self):
        """Session rows enriched for the dashboard session picker.

        Each row carries the base session fields plus parent_session_id,
        child_subagent_id, child_role, children, and lineage. The child
        fields come from list_links(): a session that IS a child carries
        the link's parent id, subagent id, and role. children lists the
        distinct child session ids the session spawned. lineage is the
        compaction conversation group, ordered by first_seen oldest first,
        and always includes the session itself. A session in no compaction
        row has lineage [self]. Read-only: PRAGMA and table reads only.
        """
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT session_id, request_count, first_seen, last_activity "
                "FROM sessions ORDER BY last_activity DESC").fetchall()
            sessions = [dict(row) for row in rows]
            children = {}
            child_info = {}
            for link in self.list_links():
                child = link.get("child_session_id")
                if not child:
                    continue
                # The first link row for a child wins.
                child_info.setdefault(child, {
                    "parent_session_id": link.get("parent_session_id"),
                    "child_subagent_id": link.get("child_subagent_id"),
                    "child_role": link.get("child_role"),
                })
                parent = link.get("parent_session_id")
                if parent:
                    bucket = children.setdefault(parent, [])
                    if child not in bucket:
                        bucket.append(child)
            lineage = self._lineage_map(conn)
            for row in sessions:
                sid = row["session_id"]
                info = child_info.get(sid)
                row["parent_session_id"] = (
                    info["parent_session_id"] if info else None)
                row["child_subagent_id"] = (
                    info["child_subagent_id"] if info else None)
                row["child_role"] = info["child_role"] if info else None
                row["children"] = list(children.get(sid, []))
                group = lineage.get(sid)
                if group:
                    row["lineage"] = list(group)
                else:
                    # The empty session id never appears in any lineage.
                    row["lineage"] = [sid] if sid else []
            return sessions
        finally:
            conn.close()

    def _lineage_map(self, conn):
        """Map session_id to its compaction lineage, oldest first.

        Every compactions row is an undirected edge between session_id and
        old_session_id. A row with an empty id on either side is skipped,
        so the empty session id never joins a group. Connected components
        are ordered by first_seen: the sessions table supplies it, and a
        member missing from sessions falls back to MIN(started_at) from
        requests. A member with no timestamp sorts last. Sessions in no
        compaction row are absent from the map; the caller defaults them
        to [self].
        """
        rows = conn.execute(
            "SELECT session_id, old_session_id FROM compactions").fetchall()
        nodes = set()
        edges = []
        for row in rows:
            sid, old = row[0], row[1]
            if not sid or not old:
                continue
            edges.append((sid, old))
            nodes.add(sid)
            nodes.add(old)
        if not nodes:
            return {}
        root = {node: node for node in nodes}

        def find(node):
            while root[node] != node:
                root[node] = root[root[node]]
                node = root[node]
            return node

        for sid, old in edges:
            left, right = find(sid), find(old)
            if left != right:
                root[right] = left
        first_seen = {row[0]: row[1] for row in conn.execute(
            "SELECT session_id, first_seen FROM sessions")}
        missing = sorted(node for node in nodes
                         if first_seen.get(node) is None)
        if missing:
            placeholders = ", ".join("?" for _ in missing)
            for row in conn.execute(
                    "SELECT session_id, MIN(started_at) FROM requests "
                    "WHERE session_id IN (%s) GROUP BY session_id"
                    % placeholders, missing):
                if row[1] is not None:
                    first_seen[row[0]] = row[1]
        groups = {}
        for node in nodes:
            groups.setdefault(find(node), []).append(node)
        lineage = {}
        for members in groups.values():
            ordered = sorted(members, key=lambda sid: (
                first_seen.get(sid) is None,
                first_seen.get(sid) or 0.0,
                sid))
            for sid in ordered:
                lineage[sid] = ordered
        return lineage

    def list_turns(self, session_id):
        """Attempt rows for one session, oldest first.

        Rows carry aux_task plus parsed usage and breakdown. Rows stored
        before wave 13 carry breakdown null until the writer backfill lands.
        A database without the column reads null instead of failing.
        """
        conn = self._reader()
        try:
            columns = (
                "api_request_id, turn_id, api_call_count, retry_count, status, "
                "started_at, ended_at, duration_ms, model, finish_reason, "
                "message_count, tool_count, request_char_count, "
                "approx_input_tokens, aux_task, usage")
            if self._has_column(conn, "requests", "breakdown"):
                columns += ", breakdown"
            rows = conn.execute(
                "SELECT %s FROM requests WHERE session_id = ? "
                "ORDER BY started_at ASC" % columns,
                (session_id,)).fetchall()
            turns = []
            for row in rows:
                turn = dict(row)
                turn["usage"] = _load_json(turn.get("usage"))
                turn["breakdown"] = _load_json(turn.get("breakdown"))
                turns.append(turn)
            return turns
        finally:
            conn.close()

    def _has_column(self, conn, table, column):
        """True when the table carries the column. PRAGMA reads never write."""
        rows = conn.execute("PRAGMA table_info(%s)" % table).fetchall()
        return any(row[1] == column for row in rows)

    def list_compactions(self, session_id):
        """Compaction events for one session, oldest first, with link objects.

        A compaction can record the session it was stored under or the
        session id it replaced (a rotated commit moves the transcript), so
        both sides match. Each row carries before, after, and compression
        links: {api_request_id, session_id, index} or null. The index is the
        1-based position of the request inside its own session, aux rows
        included. The link queries search both session ids plus the empty
        session id, because live compression rows carry the empty id.
        """
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT id, session_id, old_session_id, kind, reason, "
                "before_tokens, after_tokens, messages_removed, at "
                "FROM compactions WHERE session_id = ? OR old_session_id = ? "
                "ORDER BY at ASC",
                (session_id, session_id)).fetchall()
            compactions = [dict(row) for row in rows]
            for compaction in compactions:
                self._attach_links(conn, compaction)
            return compactions
        finally:
            conn.close()

    def _attach_links(self, conn, compaction):
        """before, after, and compression links for one compaction row."""
        sids = []
        for value in (compaction.get("session_id"), compaction.get("old_session_id")):
            if value and value not in sids:
                sids.append(value)
        sids.append("")
        placeholders = ", ".join("?" for _ in sids)
        base = ("SELECT api_request_id, session_id, started_at FROM requests "
                "WHERE session_id IN (%s)" % placeholders)
        at = compaction["at"]
        before = conn.execute(
            base + " AND aux_task IS NULL AND started_at <= ? "
            "ORDER BY started_at DESC LIMIT 1",
            sids + [at]).fetchone()
        after = conn.execute(
            base + " AND aux_task IS NULL AND started_at >= ? "
            "ORDER BY started_at ASC LIMIT 1",
            sids + [at]).fetchone()
        compression = conn.execute(
            base + " AND aux_task = 'compression' AND started_at <= ? "
            "ORDER BY started_at DESC LIMIT 1",
            sids + [at]).fetchone()
        compaction["before"] = self._link_row(conn, before)
        compaction["after"] = self._link_row(conn, after)
        compaction["compression"] = self._link_row(conn, compression)

    def _link_row(self, conn, row):
        """One link object. Null when no request matches."""
        if row is None:
            return None
        count = conn.execute(
            "SELECT COUNT(*) FROM requests WHERE session_id = ? AND started_at < ?",
            (row[1], row[2])).fetchone()[0]
        return {"api_request_id": row[0], "session_id": row[1],
                "index": int(count) + 1}

    def search(self, query, limit=100):
        """FTS5 MATCH when active, LIKE fallback otherwise."""
        if self._fts_active:
            conn = self._reader()
            try:
                # Quote the query as an FTS5 phrase. A raw query with hyphens
                # parses as column references and raises "no such column".
                phrase = '"' + query.replace('"', '') + '"'
                rows = conn.execute(
                    "SELECT DISTINCT f.api_request_id FROM requests_fts f "
                    "JOIN requests r ON r.api_request_id = f.api_request_id "
                    "WHERE f.content_text MATCH ? LIMIT ?",
                    (phrase, limit)).fetchall()
                return [row[0] for row in rows]
            finally:
                conn.close()
        conn = self._reader()
        try:
            # Escape LIKE metacharacters so a query of wildcards stays literal.
            escaped = (query.replace("\\", "\\\\")
                               .replace("%", "\\%")
                               .replace("_", "\\_"))
            pattern = "%" + escaped + "%"
            rows = conn.execute(
                "SELECT api_request_id FROM requests "
                "WHERE system_prompt LIKE ? ESCAPE '\\' "
                "OR messages LIKE ? ESCAPE '\\' "
                "OR tools LIKE ? ESCAPE '\\' LIMIT ?",
                (pattern, pattern, pattern, limit)).fetchall()
            return [row[0] for row in rows]
        finally:
            conn.close()

    def stats(self):
        conn = self._reader()
        try:
            count = conn.execute("SELECT COUNT(*) FROM requests").fetchone()[0]
            total = conn.execute(
                "SELECT COALESCE(SUM(stored_payload_bytes), 0) FROM requests").fetchone()[0]
            return {
                "schema_version": SCHEMA_VERSION,
                "requests": count,
                "payload_bytes": total,
                "fts_active": self._fts_active,
            }
        finally:
            conn.close()

    # -- read helpers for the dashboard backend ----------------------------

    def fingerprint(self):
        """(count, max started_at). Change detection across processes."""
        conn = self._reader()
        try:
            row = conn.execute(
                "SELECT COUNT(*), COALESCE(MAX(started_at), 0) FROM requests").fetchone()
            return (int(row[0]), float(row[1]))
        finally:
            conn.close()

    def list_links(self):
        """Distinct child links from subagent hooks, for session grouping."""
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT DISTINCT parent_session_id, child_session_id, "
                "child_subagent_id, child_role FROM requests "
                "WHERE child_session_id IS NOT NULL AND child_session_id != '' "
                "ORDER BY child_session_id").fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

    def briefs(self, api_request_ids):
        """Lightweight metadata rows for search results. No payload columns."""
        ids = [rid for rid in api_request_ids if rid]
        if not ids:
            return []
        placeholders = ", ".join("?" for _ in ids)
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT api_request_id, session_id, turn_id, model, status, "
                "started_at, message_count, tool_count, approx_input_tokens "
                "FROM requests WHERE api_request_id IN (%s)" % placeholders,
                ids).fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()