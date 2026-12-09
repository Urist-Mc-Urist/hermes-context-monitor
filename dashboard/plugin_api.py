"""Context Monitor dashboard backend.

Mounted by Hermes at /api/plugins/hermes-context-monitor/. The dashboard
scanner mounts this file because dashboard/manifest.json declares the api
field (hermes_cli/web_server_dashboard.py:621,657). The plugin is api-only:
the desktop half carries the interface, the dashboard web UI stays unbuilt.

Reads are read-only. The only write paths are capture itself, in the agent
process, and the explicit /clear gesture behind a confirmation header or a
confirmation body field.

The core imports this file standalone, not as part of the plugin package.
The plugin package loads by path below, the hermes-mobile-app-connector
_load_sibling pattern. The FastAPI import is soft so the module stays
importable for tests and for hosts without the dashboard stack.
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import os
import sys
import time
from pathlib import Path

try:
    from fastapi import (APIRouter, Body, Depends, Header, HTTPException, Query,
                         WebSocket, WebSocketDisconnect)
except Exception:  # Tests and hosts without the dashboard stack.
    class APIRouter:  # type: ignore
        def __init__(self, *_args, **_kwargs):
            self.routes = []

        def get(self, *_args, **_kwargs):
            return lambda fn: fn

        def post(self, *_args, **_kwargs):
            return lambda fn: fn

        def websocket(self, *_args, **_kwargs):
            return lambda fn: fn

    def Depends(dependency=None, **_kwargs):  # type: ignore
        return dependency

    class HTTPException(Exception):  # type: ignore
        def __init__(self, status_code: int, detail: str):
            super().__init__(detail)
            self.status_code = status_code
            self.detail = detail

    def Query(default=None, **_kwargs):  # type: ignore
        return default

    def Header(default=None, **_kwargs):  # type: ignore
        return default

    def Body(default=None, **_kwargs):  # type: ignore
        return default

    class WebSocket:  # type: ignore
        pass

    class WebSocketDisconnect(Exception):  # type: ignore
        pass


PLUGIN_NAME = "hermes-context-monitor"
PLUGIN_VERSION = "0.1.0"
CLEAR_CONFIRM_HEADER = "x-context-monitor-confirm"
CLEAR_CONFIRM_VALUE = "wipe"
EVENT_POLL_SECONDS = 2.0
SEARCH_LIMIT_MAX = 200

ROOT = Path(__file__).resolve().parent.parent


async def _profile_request_scope(profile: str = Query(None)):
    """Bind one plugin request to its explicitly selected Hermes profile.

    Follows the hermes-memory-ui pattern. The helper is private and off the
    public API allow-list, so validate warns on the import without failing.
    An explicit profile fails closed with HTTP 501 when the helper is absent.
    """
    requested = (profile or "").strip()
    try:
        from hermes_cli.web_server_profiles import _config_profile_scope
    except (ImportError, AttributeError) as exc:
        if requested and requested.lower() != "current":
            raise HTTPException(
                status_code=501,
                detail="This Hermes version cannot safely scope plugin requests to another profile.",
            ) from exc
        yield
        return

    with _config_profile_scope(requested or None):
        yield


router = APIRouter(dependencies=[Depends(_profile_request_scope)])


def _load_plugin_package():
    """Load the plugin root package by path, the _load_sibling pattern."""
    mod_name = "hermes_context_monitor_pkg"
    if mod_name in sys.modules:
        return sys.modules[mod_name]
    init_file = ROOT / "__init__.py"
    spec = importlib.util.spec_from_file_location(
        mod_name, init_file, submodule_search_locations=[str(ROOT)])
    if spec is None or spec.loader is None:
        raise ImportError("cannot load %s" % init_file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(mod_name, None)
        raise
    return module


_pkg = _load_plugin_package()
Store = importlib.import_module(_pkg.__name__ + ".context_monitor.store").Store


def _hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home()).expanduser()
    except Exception:
        return Path(os.environ.get("HERMES_HOME", "~/.hermes")).expanduser()


def _plugin_settings() -> dict:
    """Plugin settings from config.yaml. Display and caps only, never raises."""
    try:
        try:
            import yaml
        except ImportError:
            import hermes_yaml as yaml
        data = yaml.safe_load(
            (_hermes_home() / "config.yaml").read_text(encoding="utf-8")) or {}
        entries = data.get("plugins") if isinstance(data, dict) else None
        entries = entries.get("entries") if isinstance(entries, dict) else None
        entry = entries.get(PLUGIN_NAME) if isinstance(entries, dict) else None
        settings = entry.get("settings") if isinstance(entry, dict) else None
        return settings if isinstance(settings, dict) else {}
    except Exception:
        return {}


def _setting_int(settings: dict, key: str, default: int) -> int:
    try:
        return int(settings.get(key, default))
    except (TypeError, ValueError):
        return default


def _open_store() -> Store:
    """Reader store for the active profile scope.

    plugins.plugin_storage is on the public API allow-list. plugin_data_dir
    resolves get_hermes_home() per call, so the path follows the profile
    scope bound by the request dependency. Store.init() issues only
    IF NOT EXISTS DDL; the backend never writes content.
    """
    from plugins.plugin_storage import plugin_data_dir
    settings = _plugin_settings()
    db_path = plugin_data_dir(PLUGIN_NAME) / "context.db"
    return Store(
        db_path=db_path,
        retention_requests=_setting_int(settings, "retention_requests", 500),
        retention_days=_setting_int(settings, "retention_days", 7),
        max_request_bytes=_setting_int(settings, "max_request_bytes", 1048576),
        max_total_bytes=_setting_int(settings, "max_total_bytes", 524288000),
    )


# -- routes -----------------------------------------------------------------


@router.get("/health")
def health():
    store = _open_store()
    settings = _plugin_settings()
    return {
        "plugin": PLUGIN_NAME,
        "version": PLUGIN_VERSION,
        "capture_enabled": bool(settings.get("capture_enabled", True)),
        "redact_enabled": bool(settings.get("redact_enabled", True)),
        "refetch_busy_ms": _setting_int(settings, "refetch_busy_ms", 5000),
        "store": store.stats(),
        "retention": {
            "requests": store.retention_requests,
            "days": store.retention_days,
            "max_request_bytes": store.max_request_bytes,
            "max_total_bytes": store.max_total_bytes,
        },
        "at": time.time(),
    }


@router.get("/sessions")
def sessions():
    store = _open_store()
    return {"sessions": store.list_sessions(), "links": store.list_links()}


@router.get("/sessions/{sid}/turns")
def session_turns(sid: str):
    store = _open_store()
    return {"session_id": sid, "turns": store.list_turns(sid)}


@router.get("/requests/{rid}")
def request_detail(rid: str):
    store = _open_store()
    record = store.get(rid)
    if record is None:
        raise HTTPException(status_code=404, detail="No captured request with that id.")
    return record


@router.get("/search")
def search(q: str = Query(None), limit: int = Query(50)):
    query = (q or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="A query string is required.")
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = 50
    limit = max(1, min(limit, SEARCH_LIMIT_MAX))
    store = _open_store()
    ids = store.search(query, limit=limit)
    return {"query": query, "count": len(ids), "results": store.briefs(ids)}


@router.get("/diff")
def diff(left: str = Query(None), right: str = Query(None)):
    if not left or not right:
        raise HTTPException(
            status_code=400,
            detail="Both left and right request ids are required.")
    store = _open_store()
    a = store.get(left)
    b = store.get(right)
    if a is None or b is None:
        raise HTTPException(
            status_code=404,
            detail="One or both request ids are not captured.")
    return diff_records(a, b)


@router.post("/clear")
def clear(x_context_monitor_confirm: str = Header(None),
          body: dict = Body(None)):
    """Wipe the store. The desktop bridge cannot set headers (PluginRestOptions
    carries no header field), so a confirmation body field works too."""
    confirm = (x_context_monitor_confirm or "").strip().lower()
    if not confirm and isinstance(body, dict):
        confirm = str(body.get("confirm") or "").strip().lower()
    if confirm != CLEAR_CONFIRM_VALUE:
        raise HTTPException(
            status_code=400,
            detail="Confirm the wipe with the %s: %s header, or a JSON body "
                   'of {"confirm": "%s"}.'
                   % (CLEAR_CONFIRM_HEADER, CLEAR_CONFIRM_VALUE,
                      CLEAR_CONFIRM_VALUE))
    store = _open_store()
    store.clear()
    return {"cleared": True, "at": time.time()}


# -- websocket ---------------------------------------------------------------


def _ws_upgrade_authorized(ws) -> bool:
    """Authorize a WS upgrade via the dashboard's canonical gates.

    The same pair every core WS route runs, the kanban pattern. Fails closed
    when the gates are unavailable.
    """
    try:
        from hermes_cli import web_server_chat as _ws
    except Exception:
        return False
    try:
        return bool(_ws._ws_auth_ok(ws)) and bool(_ws._ws_request_is_allowed(ws))
    except Exception:
        return False


def _fingerprint_safe():
    """(count, max started_at), or None when the store is unreachable."""
    try:
        return _open_store().fingerprint()
    except Exception:
        return None


@router.websocket("/events")
async def events(ws: WebSocket):
    """Tail the store and push a capture event when the fingerprint moves.

    Capture runs in the agent process, this backend in the web server
    process. The fingerprint poll bridges the two without IPC. Polling stays
    the floor: the desktop page keeps its refetch interval either way.
    """
    if not _ws_upgrade_authorized(ws):
        await ws.close(code=1008)
        return
    await ws.accept()
    fingerprint = _fingerprint_safe()
    try:
        await ws.send_json({
            "type": "hello",
            "requests": (fingerprint or (0, 0.0))[0],
            "latest_started_at": (fingerprint or (0, 0.0))[1],
            "at": time.time(),
        })
        while True:
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=EVENT_POLL_SECONDS)
                if msg.get("type") == "websocket.disconnect":
                    return
            except asyncio.TimeoutError:
                pass  # no client message: poll the store
            current = _fingerprint_safe()
            if current is not None and current != fingerprint:
                fingerprint = current
                await ws.send_json({
                    "type": "capture",
                    "requests": current[0],
                    "latest_started_at": current[1],
                    "at": time.time(),
                })
    except WebSocketDisconnect:
        return
    except asyncio.CancelledError:
        return
    except Exception:
        try:
            await ws.close()
        except Exception:
            pass


# -- diff --------------------------------------------------------------------


def diff_records(left, right):
    """Compare two captured records: prompt, messages, tools. Pure function."""
    lp = left.get("system_prompt") or ""
    rp = right.get("system_prompt") or ""
    lm = left.get("messages") or []
    rm = right.get("messages") or []
    lt = _tool_names(left.get("tools") or [])
    rt = _tool_names(right.get("tools") or [])
    messages = _diff_messages(lm, rm)
    return {
        "left": left.get("api_request_id"),
        "right": right.get("api_request_id"),
        "system_prompt": {
            "changed": lp != rp,
            "left_chars": len(lp),
            "right_chars": len(rp),
        },
        "messages": messages,
        "tools": {
            "added": [name for name in rt if name not in lt],
            "removed": [name for name in lt if name not in rt],
        },
        "cache_impact": _cache_impact(lp != rp, messages),
    }


def _tool_name(tool):
    if not isinstance(tool, dict):
        return ""
    name = tool.get("name")
    if not name and isinstance(tool.get("function"), dict):
        name = tool["function"].get("name")
    return str(name) if name else ""


def _tool_names(tools):
    names = []
    for tool in tools:
        name = _tool_name(tool)
        if name:
            names.append(name)
    return names


def _message_key(message):
    if not isinstance(message, dict):
        return repr(message)
    content = message.get("content")
    if isinstance(content, list):
        content = json.dumps(content, sort_keys=True)
    return (str(message.get("role") or ""), str(content or ""))


def _message_brief(message):
    if not isinstance(message, dict):
        return {"role": "?", "chars": 0, "tool_calls": 0, "preview": ""}
    content = message.get("content")
    if isinstance(content, list):
        content = json.dumps(content)
    text = str(content or "")
    return {
        "role": message.get("role") or "?",
        "chars": len(text),
        "tool_calls": len(message.get("tool_calls") or []),
        "preview": text[:120],
    }


def _diff_messages(lm, rm):
    common = 0
    while (common < min(len(lm), len(rm))
           and _message_key(lm[common]) == _message_key(rm[common])):
        common += 1
    changed = []
    added = []
    removed = []
    overlap = min(len(lm), len(rm))
    for index in range(common, overlap):
        changed.append({
            "index": index,
            "left": _message_brief(lm[index]),
            "right": _message_brief(rm[index]),
        })
    for index in range(overlap, len(rm)):
        added.append({"index": index, "message": _message_brief(rm[index])})
    for index in range(overlap, len(lm)):
        removed.append({"index": index, "message": _message_brief(lm[index])})
    return {
        "common_prefix": common,
        "changed": changed,
        "added": added,
        "removed": removed,
        "left_count": len(lm),
        "right_count": len(rm),
    }


def _cache_impact(prompt_changed, messages):
    if prompt_changed:
        return "System prompt changed: the prompt cache invalidates from the first byte."
    changed = messages.get("changed") or []
    if changed:
        return "Message content changed at index %d: the cached prefix ends there." % changed[0]["index"]
    added = messages.get("added") or []
    if added:
        return "Messages appended at index %d: the cached prefix still applies." % added[0]["index"]
    return "No content changes: the cached prefix fully applies."