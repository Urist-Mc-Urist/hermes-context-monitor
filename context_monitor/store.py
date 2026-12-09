"""SQLite ring: write, read, prune, query.

WAL mode, one writer thread, short-lived reader connections. The writer
connection can be injected (plugin_db); readers open their own to db_path.
Retention prunes on write: count cap, age cap, total-bytes cap.
"""

import json
import sqlite3
import time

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
        self.dropped = 0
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
        sections = json.dumps(record.get("sections") or [])
        payload, truncated = self._fit_payload(payload, len(sections.encode("utf-8")))
        system_prompt = payload.get("system_prompt") or ""
        encoded = {key: json.dumps(value) for key, value in payload.items()
                   if key != "system_prompt"}
        payload_bytes = (len(system_prompt.encode("utf-8"))
                         + sum(len(value.encode("utf-8")) for value in encoded.values())
                         + len(sections.encode("utf-8")))
        conn = self._writer()
        with conn:
            conn.execute(
                "INSERT OR REPLACE INTO requests (%s) VALUES (%s)"
                % (", ".join(name.split(" ")[0] for name in REQUEST_COLUMNS),
                   ", ".join("?" for _ in REQUEST_COLUMNS)),
                (
                    rid,
                    record.get("session_id") or "",
                    record.get("turn_id") or "",
                    record.get("task_id") or "",
                    record.get("api_call_count"),
                    record.get("retry_count"),
                    record.get("platform") or "",
                    record.get("model") or "",
                    record.get("provider") or "",
                    record.get("base_url") or "",
                    record.get("api_mode") or "",
                    record.get("message_count"),
                    record.get("tool_count"),
                    record.get("approx_input_tokens"),
                    record.get("request_char_count"),
                    record.get("max_tokens"),
                    record.get("started_at"),
                    record.get("ended_at"),
                    record.get("duration_ms"),
                    record.get("status") or "pending",
                    record.get("finish_reason"),
                    json.dumps(record["usage"]) if record.get("usage") is not None else None,
                    json.dumps(record["error"]) if record.get("error") is not None else None,
                    system_prompt,
                    encoded["messages"],
                    encoded["tools"],
                    encoded["body"],
                    sections,
                    record.get("aux_task"),
                    record.get("parent_session_id"),
                    record.get("child_session_id"),
                    record.get("child_subagent_id"),
                    record.get("child_role"),
                    1 if truncated else 0,
                    payload_bytes,
                ))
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
        self.dropped = 0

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
            for key in ("usage", "error", "sections"):
                value = record.get(key)
                if isinstance(value, str):
                    try:
                        record[key] = json.loads(value)
                    except ValueError:
                        pass
            for key in ("messages", "tools", "body"):
                value = record.get(key)
                if isinstance(value, str):
                    try:
                        record[key] = json.loads(value)
                    except ValueError:
                        pass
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

    def list_turns(self, session_id):
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT api_request_id, turn_id, api_call_count, retry_count, status, "
                "started_at, ended_at, duration_ms, model, finish_reason, "
                "message_count, tool_count, request_char_count, approx_input_tokens "
                "FROM requests WHERE session_id = ? ORDER BY started_at ASC",
                (session_id,)).fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

    def list_compactions(self, session_id):
        """Compaction events for one session, oldest first. A compaction can
        record the session it was stored under or the session id it replaced
        (a rotated commit moves the transcript), so both sides match."""
        conn = self._reader()
        try:
            rows = conn.execute(
                "SELECT id, session_id, old_session_id, kind, reason, "
                "before_tokens, after_tokens, messages_removed, at "
                "FROM compactions WHERE session_id = ? OR old_session_id = ? "
                "ORDER BY at ASC",
                (session_id, session_id)).fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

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
                "dropped": self.dropped,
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