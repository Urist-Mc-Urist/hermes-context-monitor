"""Hook callbacks: build records, enqueue, worker writes to SQLite.

Every callback is def cb(**kwargs) and wrapped in try/except, per the
fail-open hook contract. The agent thread does one record dict and one
queue put; the worker thread owns all SQLite writes.
"""

import logging
import queue
import threading
import time
import urllib.parse

logger = logging.getLogger("hermes.context_monitor")

IDENTITY_FIELDS = (
    "session_id", "turn_id", "task_id", "api_request_id",
    "platform", "model", "provider", "base_url", "api_mode",
)

COUNT_FIELDS = (
    "api_call_count", "retry_count", "message_count", "tool_count",
    "approx_input_tokens", "request_char_count", "max_tokens",
)


def _duration_ms(kwargs):
    """Convert the host api_duration (seconds) to the stored ms column.

    The host reports api_duration as a float of seconds (time.time() minus
    the start). The column and the UI read milliseconds, so the conversion
    happens here once, at the boundary.
    """
    value = kwargs.get("api_duration")
    if value is None:
        return None
    try:
        return float(value) * 1000.0
    except (TypeError, ValueError):
        return None


def _sanitize_base_url(url):
    """Strip userinfo and pattern-redact a provider base URL.

    base_url is an identity field outside the content redaction pass. A
    credential embedded in it, as userinfo or as a key-shaped value in the
    query, is removed here so it never reaches storage.
    """
    if not isinstance(url, str) or not url:
        return url or ""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    netloc = parts.netloc
    if "@" in netloc:
        netloc = netloc.rsplit("@", 1)[1]
    cleaned = urllib.parse.urlunsplit(
        (parts.scheme, netloc, parts.path, parts.query, parts.fragment))
    from .redact import redact
    return redact(cleaned)[0]


class CaptureSink:
    """Bounded queue between the agent-thread callbacks and the store."""

    def __init__(self, store, *, max_queue=200, redact_enabled=True):
        self._store = store
        self._queue = queue.Queue(maxsize=max_queue)
        self._redact_enabled = bool(redact_enabled)
        self._stop = threading.Event()
        self._worker = None
        self._drop_logged = False
        self.dropped = 0
        self._links = {}  # child_session_id -> parent/link fields

    # -- lifecycle ---------------------------------------------------------

    def start(self):
        if self._worker is not None:
            return
        self._worker = threading.Thread(target=self._run, daemon=True,
                                        name="ctxmon-writer")
        self._worker.start()

    def shutdown(self, timeout=2.0):
        self._stop.set()
        if self._worker is not None:
            self._worker.join(timeout=timeout)
        self.flush()

    def flush(self):
        """Drain pending items synchronously. Used by tests and shutdown."""
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                return
            try:
                self._process(item)
            except Exception:
                logger.warning("context monitor: item dropped", exc_info=True)

    # -- callbacks ---------------------------------------------------------

    def on_pre_api_request(self, **kwargs):
        self._capture(kwargs, aux_task=None)

    def on_post_api_request(self, **kwargs):
        try:
            rid = kwargs.get("api_request_id") or ""
            if not rid:
                return
            self._put(("update", rid, {
                "status": "ok",
                "usage": kwargs.get("usage"),
                "finish_reason": kwargs.get("finish_reason"),
                "ended_at": kwargs.get("ended_at"),
                "duration_ms": _duration_ms(kwargs),
            }))
        except Exception:
            logger.warning("context monitor: post_api_request capture failed", exc_info=True)

    def on_api_request_error(self, **kwargs):
        try:
            rid = kwargs.get("api_request_id") or ""
            if not rid:
                return
            error = kwargs.get("error") or {}
            self._put(("update", rid, {
                "status": "error",
                "error": {
                    "type": error.get("type"),
                    "message": error.get("message"),
                    "status_code": kwargs.get("status_code"),
                    "retry_count": kwargs.get("retry_count"),
                    "retryable": kwargs.get("retryable"),
                    "reason": kwargs.get("reason"),
                },
                "ended_at": kwargs.get("ended_at"),
                "duration_ms": _duration_ms(kwargs),
            }))
        except Exception:
            logger.warning("context monitor: api_request_error capture failed", exc_info=True)

    def on_pre_auxiliary_call(self, **kwargs):
        self._capture(kwargs, aux_task=kwargs.get("aux_task") or "auxiliary")

    def on_post_auxiliary_call(self, **kwargs):
        try:
            rid = kwargs.get("api_request_id") or ""
            if not rid:
                return
            error = kwargs.get("error")
            if error:
                # Auxiliary calls report failures through this one hook: error
                # is a string and error_type the class name. There is no
                # separate api_request_error signal on the auxiliary path.
                update = {
                    "status": "error",
                    "error": {
                        "type": kwargs.get("error_type"),
                        "message": error,
                    },
                    "ended_at": kwargs.get("ended_at"),
                    "duration_ms": _duration_ms(kwargs),
                }
            else:
                update = {
                    "status": "ok",
                    "usage": kwargs.get("usage"),
                    "finish_reason": kwargs.get("finish_reason"),
                    "ended_at": kwargs.get("ended_at"),
                    "duration_ms": _duration_ms(kwargs),
                }
            self._put(("update", rid, update))
        except Exception:
            logger.warning("context monitor: post_auxiliary_call capture failed", exc_info=True)

    def on_subagent_start(self, **kwargs):
        try:
            child = kwargs.get("child_session_id")
            if not child:
                return
            self._links[child] = {
                "parent_session_id": kwargs.get("parent_session_id"),
                "child_session_id": child,
                "child_subagent_id": kwargs.get("child_subagent_id"),
                "child_role": kwargs.get("child_role"),
            }
        except Exception:
            logger.warning("context monitor: subagent_start capture failed", exc_info=True)

    def on_subagent_stop(self, **kwargs):
        try:
            child = kwargs.get("child_session_id")
            if child and child in self._links:
                self._links[child]["status"] = kwargs.get("child_status")
        except Exception:
            logger.warning("context monitor: subagent_stop capture failed", exc_info=True)

    def on_post_compaction(self, **kwargs):
        """One record per committed compaction. The hook payload carries no
        transcript content: tokens, counts, and enum-shaped labels only."""
        try:
            self._put(("compaction", {
                "session_id": kwargs.get("session_id") or "",
                "old_session_id": kwargs.get("old_session_id") or "",
                "kind": kwargs.get("kind"),
                "reason": kwargs.get("reason"),
                "before_tokens": kwargs.get("before_tokens"),
                "after_tokens": kwargs.get("after_tokens"),
                "messages_removed": kwargs.get("messages_removed"),
                "at": time.time(),
            }))
        except Exception:
            logger.warning("context monitor: post_compaction capture failed", exc_info=True)

    # -- internals ---------------------------------------------------------

    def _capture(self, kwargs, aux_task):
        """Agent-thread path: build the record dict, enqueue. Nothing else."""
        try:
            self._put(("insert", self._build_record(kwargs, aux_task)))
        except Exception:
            logger.warning("context monitor: pre-request capture failed", exc_info=True)

    def _build_record(self, kwargs, aux_task):
        record = {field: kwargs.get(field) for field in IDENTITY_FIELDS}
        for field in COUNT_FIELDS:
            record[field] = kwargs.get(field)
        record["started_at"] = kwargs.get("started_at")
        record["status"] = "pending"
        record["aux_task"] = aux_task
        request = kwargs.get("request")
        body = request.get("body") if isinstance(request, dict) else None
        if isinstance(body, dict):
            # Header material never reaches storage, redaction on or off.
            body = dict(body)
            body.pop("extra_headers", None)
            body.pop("headers", None)
        record["system_prompt"] = kwargs.get("system_prompt") or ""
        record["messages"] = kwargs.get("request_messages") or []
        record["tools"] = (body or {}).get("tools") or []
        record["body"] = body
        # The host swaps the whole request payload for a _truncated marker
        # once it exceeds HERMES_PLUGIN_PAYLOAD_MAX_CHARS. Name the gap so
        # the panel can explain an empty tools list against a tool_count row.
        record["hook_capped"] = bool(
            isinstance(request, dict) and request.get("_truncated"))
        links = self._links.get(record.get("session_id"))
        if links:
            record.update(links)
        return record

    def _put(self, item):
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            try:
                self._queue.get_nowait()
                self._log_drop()
            except queue.Empty:
                pass
            try:
                self._queue.put_nowait(item)
            except queue.Full:
                self.dropped += 1

    def _log_drop(self):
        self.dropped += 1
        if not self._drop_logged:
            self._drop_logged = True
            logger.warning("context monitor: queue overflow, oldest pending record dropped")

    def _process(self, item):
        kind = item[0]
        if kind == "insert":
            record = item[1]
            if self._redact_enabled:
                self._redact_record(record)
            from .sections import classify
            record["sections"] = classify(record.get("system_prompt") or "")
            self._store.insert(record)
        elif kind == "update":
            self._store.update(item[1], **self._redact_update(item[2]))
        elif kind == "compaction":
            self._store.insert_compaction(item[1])

    def _redact_record(self, record):
        from .redact import redact, redact_value

        record["system_prompt"] = redact(record.get("system_prompt") or "")[0]
        record["base_url"] = _sanitize_base_url(record.get("base_url"))
        record["messages"] = [
            redact_value(message) for message in record.get("messages") or []
        ]
        record["tools"] = [
            redact_value(tool) for tool in record.get("tools") or []
        ]
        if record.get("body") is not None:
            # The sanitized body carries a second copy of the conversation
            # and other kwargs. It gets the same pass before the write.
            record["body"] = redact_value(record["body"])

    def _redact_update(self, fields):
        """Redact outcome fields before an update write.

        Provider error text can echo a rejected key back. The update path
        gets the same pattern pass as insert records, so a credential cannot
        land in the error column unredacted.
        """
        if not self._redact_enabled:
            return fields
        error = fields.get("error")
        if error is None:
            return fields
        from .redact import redact_value
        redacted = dict(fields)
        redacted["error"] = redact_value(error)
        return redacted

    def _run(self):
        # One-shot backfill for pre-wave-13 rows. Writer thread, fail-open.
        try:
            self._store.backfill_breakdown()
        except Exception:
            logger.warning("context monitor: breakdown backfill failed", exc_info=True)
        while not self._stop.is_set():
            try:
                item = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                self._process(item)
            except Exception:
                logger.warning("context monitor: record dropped", exc_info=True)