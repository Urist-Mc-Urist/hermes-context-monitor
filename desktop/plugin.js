/**
 * Context Monitor - desktop UI.
 *
 * Shows what the focused session actually sent to the model: the classified
 * system prompt, tool schemas, messages, a per-attempt timeline, diffs
 * between two attempts, and full-text search over retained captures.
 *
 * Imports: react/jsx-runtime and @hermes/plugin-sdk only. No JSX syntax:
 * jsx()/jsxs() calls. ES2019 floor (no optional chaining, no nullish
 * coalescing) so the test harness runs on old node.
 *
 * Data: ctx.rest against the dashboard backend, React Query for cache and
 * refetch intervals, ctx.socket("/events") as an accelerator over polling,
 * and host.request('session.context_breakdown') for live category numbers.
 * Polling is the floor: 5s while the focused session is busy, 30s otherwise.
 */
import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Codicon,
  host,
  PALETTE_AREA,
  ROUTES_AREA,
  SegmentedControl,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  useQuery,
  useQueryClient,
  useValue,
} from "@hermes/plugin-sdk";

const ID = "hermes-context-monitor";
const ROUTE = "/context-monitor";
const PREFIX = [ID];
const POLL_BUSY_MS = 5000;
const POLL_IDLE_MS = 30000;
const REST_TIMEOUT_MS = 10000;
const STALE_MS = 60000;
const TABS = [
  { id: "timeline", label: "Timeline" },
  { id: "sections", label: "Sections" },
  { id: "tools", label: "Tools" },
  { id: "messages", label: "Messages" },
  { id: "raw", label: "Raw" },
  { id: "diff", label: "Diff" },
  { id: "search", label: "Search" },
];

let CTX = null;

const CAPTION = "text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)";
const TEXT = "text-[length:var(--conversation-text-font-size)] text-foreground";
const PRE_CLASS = "max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-(--ui-bg-tertiary) p-2 text-[0.75rem]";
const ROW_CLASS = "flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-(--chrome-action-hover)";

// -- helpers -----------------------------------------------------------------

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function compact(n) {
  if (typeof n !== "number" || !isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (abs >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return String(Math.round(n));
}

function estTokens(chars) {
  return Math.max(0, Math.round((chars || 0) / 4));
}

function fmtAt(epochSeconds) {
  if (typeof epochSeconds !== "number" || !isFinite(epochSeconds)) return "";
  try {
    return new Date(epochSeconds * 1000).toLocaleString();
  } catch (error) {
    return "";
  }
}

function fmtDuration(ms) {
  if (typeof ms !== "number" || !isFinite(ms)) return "";
  if (ms < 1000) return Math.round(ms) + "ms";
  return (ms / 1000).toFixed(1) + "s";
}

function qs(params) {
  const parts = [];
  const keys = Object.keys(params);
  for (let i = 0; i < keys.length; i++) {
    const value = params[keys[i]];
    if (value === null || value === undefined || value === "") continue;
    parts.push(encodeURIComponent(keys[i]) + "=" + encodeURIComponent(String(value)));
  }
  return parts.length ? "?" + parts.join("&") : "";
}

function usagePercent(usage) {
  if (!usage) return null;
  if (typeof usage.context_percent === "number" && isFinite(usage.context_percent)) {
    return usage.context_percent;
  }
  if (typeof usage.context_used === "number" && typeof usage.context_max === "number" && usage.context_max > 0) {
    return (usage.context_used / usage.context_max) * 100;
  }
  return null;
}

// -- backend API -------------------------------------------------------------

function apiHealth() {
  return CTX.rest("/health", { timeoutMs: REST_TIMEOUT_MS });
}

function apiSessions() {
  return CTX.rest("/sessions", { timeoutMs: REST_TIMEOUT_MS });
}

function apiTurns(sessionId) {
  return CTX.rest("/sessions/" + encodeURIComponent(sessionId) + "/turns", { timeoutMs: REST_TIMEOUT_MS });
}

function apiRequest(rid) {
  return CTX.rest("/requests/" + encodeURIComponent(rid), { timeoutMs: REST_TIMEOUT_MS });
}

function apiDiff(left, right) {
  return CTX.rest("/diff" + qs({ left: left, right: right }), { timeoutMs: REST_TIMEOUT_MS });
}

function apiSearch(query, limit) {
  return CTX.rest("/search" + qs({ q: query, limit: limit }), { timeoutMs: REST_TIMEOUT_MS });
}

function apiClear() {
  return CTX.rest("/clear", { method: "POST", body: { confirm: "wipe" }, timeoutMs: REST_TIMEOUT_MS });
}

// -- session mapping ---------------------------------------------------------

function sessionIdShape(id) {
  if (!id) return "unknown";
  if (String(id).indexOf("cron_") === 0) return "cron";
  if (String(id).indexOf("bg_") === 0) return "background";
  if (String(id).indexOf("room_") === 0) return "room";
  if (String(id).indexOf("api_") === 0) return "api";
  if (String(id).indexOf("run_") === 0) return "run";
  if (/^\d{8}_\d{6}_[0-9a-f]+$/.test(id)) return "chat";
  return "unknown";
}

function lastSegment(id) {
  if (!id) return "";
  const parts = String(id).split("_");
  return parts.length ? parts[parts.length - 1] : "";
}

/** Match order per docs/DESIGN.md: exact runtime id, exact stored id,
 *  suffix on the last id segment, else null (the browser is the fallback). */
function resolveSession(sessionsData, runtimeId, storedId) {
  const sessions = (sessionsData && sessionsData.sessions) || [];
  if (!sessions.length) return null;
  let i;
  for (i = 0; i < sessions.length; i++) {
    if (runtimeId && sessions[i].session_id === runtimeId) return sessions[i];
  }
  for (i = 0; i < sessions.length; i++) {
    if (storedId && sessions[i].session_id === storedId) return sessions[i];
  }
  const want = lastSegment(runtimeId) || lastSegment(storedId);
  if (want) {
    for (i = 0; i < sessions.length; i++) {
      if (lastSegment(sessions[i].session_id) === want) return sessions[i];
    }
  }
  return null;
}

// -- shared chrome -----------------------------------------------------------

function Notice(props) {
  const iconClass = props.tone === "error" ? "text-(--ui-danger)" : "text-(--ui-warning)";
  return _jsxs("div", {
    className: "flex items-start gap-2 rounded-md border border-(--border) px-3 py-2",
    children: [
      _jsx(Codicon, { className: "mt-0.5 shrink-0 " + iconClass, name: props.codicon || "warning" }),
      _jsxs("div", { className: "min-w-0", children: [
        _jsx("div", { className: TEXT, children: props.title }),
        props.body ? _jsx("div", { className: "mt-0.5 " + CAPTION, children: props.body }) : null,
        props.action ? _jsx("div", { className: "mt-1.5", children: props.action }) : null,
      ] }),
    ],
  });
}

function LinkButton(props) {
  return _jsx("button", {
    className: "text-[0.75rem] text-(--ui-accent) hover:underline",
    onClick: props.onClick,
    title: props.title || "",
    type: "button",
    children: props.children,
  });
}

function Stat(props) {
  return _jsxs("div", { className: "min-w-0", children: [
    _jsx("div", { className: CAPTION, children: props.label }),
    _jsx("div", { className: "text-sm font-semibold text-foreground", children: props.value }),
    props.hint ? _jsx("div", { className: CAPTION, children: props.hint }) : null,
  ] });
}

function SectionCard(props) {
  return _jsxs("section", { className: "rounded-md border border-(--border) p-3", children: [
    _jsxs("div", { className: "flex items-center justify-between gap-2 pb-2", children: [
      _jsx("div", { className: "text-sm font-semibold text-foreground", children: props.title }),
      props.trailing || null,
    ] }),
    props.children,
  ] });
}

function OpenSettingsAction() {
  return _jsx(LinkButton, {
    onClick: () => host.navigate("/settings"),
    children: "Open settings",
  });
}

// -- socket accelerator ------------------------------------------------------

/** Push invalidation when the backend reports a new capture. The socket is a
 *  no-op on OAuth remotes; polling stays the floor either way. */
function useCaptureSocket(queryClient) {
  useEffect(() => {
    if (!CTX || typeof CTX.socket !== "function") return undefined;
    const dispose = CTX.socket("/events", (data) => {
      if (data && data.type === "capture") {
        queryClient.invalidateQueries({ queryKey: PREFIX });
      }
    });
    return dispose;
  }, [queryClient]);
}

// -- breakdown panel ---------------------------------------------------------

function BreakdownPanel(props) {
  const breakdown = props.breakdown;
  const usage = props.usage;
  const pct = usagePercent(usage);
  if (!breakdown && pct === null) {
    return _jsx(Notice, {
      body: "Live numbers arrive once a turn has run in this window.",
      codicon: "info",
      title: "No live context numbers yet",
    });
  }
  const used = breakdown ? breakdown.context_used : (usage && usage.context_used);
  const max = breakdown ? breakdown.context_max : (usage && usage.context_max);
  const shownPct = pct !== null ? Math.round(pct) : (breakdown && typeof breakdown.context_percent === "number" ? Math.round(breakdown.context_percent) : null);
  const categories = (breakdown && breakdown.categories) || [];
  const cache = breakdown && breakdown.prompt_cache;
  return _jsxs("div", { className: "grid gap-2", children: [
    _jsxs("div", { className: "grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4", children: [
      _jsx(Stat, { hint: max ? "of " + compact(max) + " window" : "window unknown", label: "Context used", value: compact(used || 0) }),
      _jsx(Stat, { hint: breakdown && breakdown.context_estimated ? "estimated" : "measured", label: "Share", value: shownPct === null ? "-" : shownPct + "%" }),
      _jsx(Stat, { label: "Model", value: (breakdown && breakdown.model) || (usage && usage.model) || "-" }),
      _jsx(Stat, { hint: cache && cache.tier ? cache.tier : "no cache report", label: "Prompt cache", value: cache && cache.estimated_until ? fmtAt(cache.estimated_until) : "-" }),
    ] }),
    categories.length
      ? _jsx("div", { className: "grid gap-1", children: categories.map((category) => _jsxs("div", { className: ROW_CLASS, children: [
          _jsx("span", { className: "h-2 w-2 shrink-0 rounded-full", style: { background: category.color || "var(--ui-text-tertiary)" } }),
          _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: category.label || category.id }),
          _jsx("span", { className: CAPTION, children: compact(category.tokens) + " tok" }),
        ] }, category.id || category.label)) })
      : _jsx("div", { className: CAPTION, children: "No category breakdown for this session." }),
  ] });
}

// -- view: timeline ----------------------------------------------------------

function groupTurns(turns) {
  const order = [];
  const byTurn = {};
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const key = turn.turn_id || turn.api_request_id;
    if (!byTurn[key]) {
      byTurn[key] = [];
      order.push(key);
    }
    byTurn[key].push(turn);
  }
  return order.map((key) => ({ turn_id: key, attempts: byTurn[key] }));
}

function TimelineView(props) {
  const turns = props.turns || [];
  if (!turns.length) {
    return _jsx("div", { className: CAPTION, children: "No captured requests for this session yet." });
  }
  const groups = groupTurns(turns);
  return _jsx("div", { className: "grid gap-3", children: groups.map((group) => _jsxs("details", { className: "rounded-md border border-(--border)", children: [
    _jsxs("summary", { className: "flex cursor-pointer items-center gap-2 px-2 py-1.5 " + TEXT, children: [
      _jsx(Codicon, { name: group.attempts.length > 1 ? "sync" : "circle-filled" }),
      _jsx("span", { className: "min-w-0 flex-1 truncate", children: fmtAt(group.attempts[0].started_at) }),
      _jsx("span", { className: CAPTION, children: group.attempts.length + " attempt" + (group.attempts.length > 1 ? "s" : "") }),
      _jsx("span", { className: CAPTION, children: group.attempts[0].status || "" }),
    ] }),
    _jsx("div", { className: "grid gap-0.5 px-1 pb-1", children: group.attempts.map((attempt) => _jsxs("button", {
      className: ROW_CLASS + (props.selectedId === attempt.api_request_id ? " bg-(--chrome-action-hover)" : ""),
      onClick: () => props.onSelect(attempt.api_request_id),
      type: "button",
      children: [
        _jsx("span", { className: "w-10 shrink-0 " + CAPTION, children: "#" + (attempt.api_call_count || 0) }),
        _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: attempt.model || "-" }),
        _jsx("span", { className: CAPTION, children: attempt.status || "" }),
        attempt.finish_reason ? _jsx("span", { className: CAPTION, children: attempt.finish_reason }) : null,
        _jsx("span", { className: CAPTION, children: fmtDuration(attempt.duration_ms) }),
      ],
    }, attempt.api_request_id)) }),
  ] }, group.turn_id)) });
}

// -- view: sections ----------------------------------------------------------

function SectionsView(props) {
  const sections = (props.detail && props.detail.sections) || [];
  if (!sections.length) {
    return _jsx("div", { className: CAPTION, children: "No classified sections in this capture." });
  }
  return _jsx("div", { className: "grid gap-1.5", children: sections.map((section) => {
    const chars = Math.max(0, (section.end || 0) - (section.start || 0));
    return _jsxs("details", { className: "rounded-md border border-(--border)", children: [
      _jsxs("summary", { className: "flex cursor-pointer items-center gap-2 px-2 py-1.5 " + TEXT, children: [
        _jsx(Codicon, { name: "file" }),
        _jsx("span", { className: "min-w-0 flex-1 truncate", children: section.label }),
        _jsx("span", { className: CAPTION, children: compact(chars) + " chars" }),
        _jsx("span", { className: CAPTION, children: "~" + compact(estTokens(chars)) + " tok" }),
      ] }),
      _jsx("pre", { className: PRE_CLASS, children: section.text }),
    ] }, section.label + ":" + section.start);
  }) });
}

// -- view: tools -------------------------------------------------------------

function toolName(tool) {
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.name === "string" && tool.name) return tool.name;
  if (tool.function && typeof tool.function === "object" && typeof tool.function.name === "string") {
    return tool.function.name;
  }
  return "";
}

function toolDescription(tool) {
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.description === "string") return tool.description;
  if (tool.function && typeof tool.function === "object" && typeof tool.function.description === "string") {
    return tool.function.description;
  }
  return "";
}

function toolParameters(tool) {
  if (!tool || typeof tool !== "object") return null;
  if (tool.parameters && typeof tool.parameters === "object") return tool.parameters;
  if (tool.input_schema && typeof tool.input_schema === "object") return tool.input_schema;
  if (tool.function && typeof tool.function === "object" && tool.function.parameters) return tool.function.parameters;
  return null;
}

function ToolsView(props) {
  const tools = (props.detail && props.detail.tools) || [];
  if (!tools.length) {
    return _jsx("div", { className: CAPTION, children: "No tool schemas in this capture." });
  }
  return _jsx("div", { className: "grid gap-1.5", children: tools.map((tool) => {
    const parameters = toolParameters(tool);
    const propertyCount = parameters && parameters.properties ? Object.keys(parameters.properties).length : 0;
    const description = toolDescription(tool);
    return _jsxs("details", { className: "rounded-md border border-(--border)", children: [
      _jsxs("summary", { className: "flex cursor-pointer items-center gap-2 px-2 py-1.5 " + TEXT, children: [
        _jsx(Codicon, { name: "wrench" }),
        _jsx("span", { className: "min-w-0 flex-1 truncate", children: toolName(tool) || "(unnamed)" }),
        _jsx("span", { className: CAPTION, children: compact(description.length) + " chars" }),
        _jsx("span", { className: CAPTION, children: propertyCount + " params" }),
      ] }),
      description ? _jsx("div", { className: "px-2 pb-1 " + CAPTION, children: description.slice(0, 240) }) : null,
      _jsx("pre", { className: PRE_CLASS, children: JSON.stringify(tool, null, 2) }),
    ] }, toolName(tool));
  }) });
}

// -- view: messages ----------------------------------------------------------

function messageChars(message) {
  const content = message && message.content;
  if (typeof content === "string") return content.length;
  if (content === null || content === undefined) return 0;
  return JSON.stringify(content).length;
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  return JSON.stringify(content, null, 2);
}

function MessagesView(props) {
  const messages = (props.detail && props.detail.messages) || [];
  if (!messages.length) {
    return _jsx("div", { className: CAPTION, children: "No messages in this capture." });
  }
  return _jsx("div", { className: "grid gap-1.5", children: messages.map((message, index) => {
    const toolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
    return _jsxs("details", { className: "rounded-md border border-(--border)", children: [
      _jsxs("summary", { className: "flex cursor-pointer items-center gap-2 px-2 py-1.5 " + TEXT, children: [
        _jsx("span", { className: "w-8 shrink-0 " + CAPTION, children: "#" + index }),
        _jsx(Codicon, { name: message && message.role === "assistant" ? "rocket" : message && message.role === "tool" ? "beaker" : "person" }),
        _jsx("span", { className: "min-w-0 flex-1 truncate", children: (message && message.role) || "?" }),
        toolCalls ? _jsx("span", { className: CAPTION, children: toolCalls + " tool calls" }) : null,
        _jsx("span", { className: CAPTION, children: compact(messageChars(message)) + " chars" }),
      ] }),
      _jsx("pre", { className: PRE_CLASS, children: messageText(message) }),
    ] }, "msg-" + index);
  }) });
}

// -- view: raw ---------------------------------------------------------------

function RawView(props) {
  if (!props.detail) {
    return _jsx("div", { className: CAPTION, children: "No capture selected." });
  }
  return _jsx("pre", { className: PRE_CLASS, children: JSON.stringify(props.detail, null, 2) });
}

// -- view: diff --------------------------------------------------------------

function DiffView(props) {
  const attempts = props.attempts || [];
  if (attempts.length < 2) {
    return _jsx("div", { className: CAPTION, children: "Need at least two captured attempts to diff. Retries and multi-call turns produce them." });
  }
  const left = props.leftId || attempts[0].api_request_id;
  const right = props.rightId || attempts[attempts.length - 1].api_request_id;
  return _jsxs("div", { className: "grid gap-3", children: [
    _jsxs("div", { className: "flex flex-wrap items-center gap-2", children: [
      _jsx("span", { className: CAPTION, children: "Left" }),
      _jsx("select", {
        className: "rounded border border-(--border) bg-transparent px-1.5 py-1 text-xs text-foreground",
        onChange: (event) => props.onLeft(event.target.value),
        value: left,
        children: attempts.map((attempt) => _jsx("option", { value: attempt.api_request_id, children: "#" + (attempt.api_call_count || 0) + " " + (attempt.model || "") + " " + fmtAt(attempt.started_at) }, attempt.api_request_id)),
      }),
      _jsx("span", { className: CAPTION, children: "Right" }),
      _jsx("select", {
        className: "rounded border border-(--border) bg-transparent px-1.5 py-1 text-xs text-foreground",
        onChange: (event) => props.onRight(event.target.value),
        value: right,
        children: attempts.map((attempt) => _jsx("option", { value: attempt.api_request_id, children: "#" + (attempt.api_call_count || 0) + " " + (attempt.model || "") + " " + fmtAt(attempt.started_at) }, attempt.api_request_id)),
      }),
    ] }),
    props.diffQuery.data
      ? _jsx(DiffResult, { diff: props.diffQuery.data })
      : props.diffQuery.error
        ? _jsx(Notice, { body: errorMessage(props.diffQuery.error), codicon: "warning", title: "Diff failed", tone: "error" })
        : _jsx("div", { className: CAPTION, children: "Loading diff..." }),
  ] });
}

function DiffResult(props) {
  const diff = props.diff;
  const messages = diff.messages || {};
  return _jsxs("div", { className: "grid gap-3", children: [
    _jsxs("div", { className: "grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3", children: [
      _jsx(Stat, { hint: diff.system_prompt ? compact(diff.system_prompt.left_chars) + " vs " + compact(diff.system_prompt.right_chars) + " chars" : "", label: "System prompt", value: diff.system_prompt && diff.system_prompt.changed ? "changed" : "same" }),
      _jsx(Stat, { label: "Messages", value: (messages.changed || []).length + " changed, " + (messages.added || []).length + " added, " + (messages.removed || []).length + " removed" }),
      _jsx(Stat, { hint: [((diff.tools || {}).added || []).length, ((diff.tools || {}).removed || []).length].join("/") + " added/removed", label: "Tools", value: (((diff.tools || {}).added || []).length + ((diff.tools || {}).removed || []).length) ? "changed" : "same" }),
    ] }),
    diff.cache_impact ? _jsx(Notice, { body: diff.cache_impact, codicon: "info", title: "Cache impact" }) : null,
    (messages.changed || []).length
      ? _jsx(SectionCard, { title: "Changed messages", children: _jsx("div", { className: "grid gap-1", children: messages.changed.map((change) => _jsxs("div", { className: ROW_CLASS, children: [
          _jsx("span", { className: "w-8 shrink-0 " + CAPTION, children: "#" + change.index }),
          _jsxs("span", { className: "min-w-0 flex-1 " + CAPTION, children: [(change.left && change.left.role) || "?", " ", (change.left && change.left.preview) || ""].join(""), }),
          _jsx(Codicon, { name: "arrow-right" }),
          _jsxs("span", { className: "min-w-0 flex-1 " + TEXT, children: [(change.right && change.right.role) || "?", " ", (change.right && change.right.preview) || ""].join(""), }),
        ] }, "changed-" + change.index)) }) })
      : null,
    (messages.added || []).length || (messages.removed || []).length
      ? _jsx(SectionCard, { title: "Added and removed", children: _jsxs("div", { className: "grid gap-1", children: [
          ...(messages.added || []).map((entry) => _jsxs("div", { className: ROW_CLASS, children: [
            _jsx("span", { className: "w-8 shrink-0 " + CAPTION, children: "+" + entry.index }),
            _jsxs("span", { className: "min-w-0 flex-1 " + CAPTION, children: [(entry.message && entry.message.role) || "?", " ", (entry.message && entry.message.preview) || ""].join(""), }),
          ] }, "added-" + entry.index)),
          ...(messages.removed || []).map((entry) => _jsxs("div", { className: ROW_CLASS, children: [
            _jsx("span", { className: "w-8 shrink-0 " + CAPTION, children: "-" + entry.index }),
            _jsxs("span", { className: "min-w-0 flex-1 " + CAPTION, children: [(entry.message && entry.message.role) || "?", " ", (entry.message && entry.message.preview) || ""].join(""), }),
          ] }, "removed-" + entry.index)),
        ] }) })
      : null,
  ] });
}

// -- view: search ------------------------------------------------------------

function SearchView(props) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const searchQ = useQuery({
    queryKey: [...PREFIX, "search", submitted],
    queryFn: () => apiSearch(submitted, 50),
    enabled: Boolean(submitted),
    staleTime: STALE_MS,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  return _jsxs("div", { className: "grid gap-3", children: [
    _jsxs("form", {
      className: "flex items-center gap-2",
      onSubmit: (event) => {
        event.preventDefault();
        setSubmitted(query.trim());
      },
      children: [
        _jsx("input", {
          className: "min-w-0 flex-1 rounded border border-(--border) bg-transparent px-2 py-1.5 text-sm text-foreground",
          onChange: (event) => setQuery(event.target.value),
          placeholder: "Search retained captures",
          type: "text",
          value: query,
        }),
        _jsx("button", { className: "rounded border border-(--border) px-2 py-1.5 text-xs text-foreground hover:bg-(--chrome-action-hover)", type: "submit", children: "Search" }),
      ],
    }),
    searchQ.data
      ? _jsx("div", { className: "grid gap-1", children: searchQ.data.results.map((result) => _jsxs("button", {
          className: ROW_CLASS,
          onClick: () => props.onSelect(result.api_request_id),
          type: "button",
          children: [
            _jsx(Codicon, { name: "search" }),
            _jsxs("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: [result.session_id, " / ", result.model || "-", " / ", result.status || ""] }),
            _jsx("span", { className: CAPTION, children: compact(result.message_count) + " msg, " + compact(result.tool_count) + " tools" }),
            _jsx("span", { className: CAPTION, children: fmtAt(result.started_at) }),
          ],
        }, result.api_request_id)) })
      : null,
    searchQ.error ? _jsx(Notice, { body: errorMessage(searchQ.error), codicon: "warning", title: "Search failed", tone: "error" }) : null,
    submitted && searchQ.data && searchQ.data.count === 0
      ? _jsx("div", { className: CAPTION, children: "No captures match this query within retention." })
      : null,
  ] });
}

// -- session browser (fallback) ----------------------------------------------

function SessionBrowser(props) {
  const sessions = (props.sessionsData && props.sessionsData.sessions) || [];
  const links = (props.sessionsData && props.sessionsData.links) || [];
  const childToParent = {};
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    if (link.child_session_id) childToParent[link.child_session_id] = link.parent_session_id || "";
  }
  return _jsx("div", { className: "grid gap-1", children: sessions.map((session) => _jsxs("button", {
    className: ROW_CLASS,
    onClick: () => props.onPick(session.session_id),
    type: "button",
    children: [
      _jsx(Codicon, { name: childToParent[session.session_id] ? "repo" : "comment" }),
      _jsxs("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: [
        session.session_id,
        childToParent[session.session_id] ? " (child of " + childToParent[session.session_id] + ")" : "",
      ] }),
      _jsx("span", { className: CAPTION, children: sessionIdShape(session.session_id) }),
      _jsx("span", { className: CAPTION, children: compact(session.request_count) + " req" }),
      _jsx("span", { className: CAPTION, children: fmtAt(session.last_activity) }),
    ] }, session.session_id)) });
}

// -- page --------------------------------------------------------------------

function ContextMonitorPage() {
  const queryClient = useQueryClient();
  const busy = useValue(host.state.busy);
  const runtimeId = useValue(host.state.focusedSessionId);
  const storedId = useValue(host.state.focusedStoredSessionId);
  const usage = useValue(host.state.focusedUsage);
  const [tab, setTab] = useState(() => {
    try {
      return (CTX && CTX.storage.get("tab")) || "timeline";
    } catch (error) {
      return "timeline";
    }
  });
  const [selectedRid, setSelectedRid] = useState(null);
  const [pinnedSid, setPinnedSid] = useState(null);
  const [leftId, setLeftId] = useState(null);
  const [rightId, setRightId] = useState(null);
  const lastSessionRef = useRef(null);
  useCaptureSocket(queryClient);

  const healthQ = useQuery({
    queryKey: [...PREFIX, "health"],
    queryFn: apiHealth,
    staleTime: STALE_MS,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  const health = healthQ.data;
  const busyPollMs = health && health.refetch_busy_ms > 0
    ? health.refetch_busy_ms
    : POLL_BUSY_MS;
  const sessionsQ = useQuery({
    queryKey: [...PREFIX, "sessions"],
    queryFn: apiSessions,
    staleTime: 0,
    retry: 1,
    refetchOnWindowFocus: false,
    refetchInterval: busy ? busyPollMs : POLL_IDLE_MS,
  });
  const session = useMemo(
    () => (pinnedSid ? findPinned(sessionsQ.data, pinnedSid) : resolveSession(sessionsQ.data, runtimeId, storedId)),
    [sessionsQ.data, runtimeId, storedId, pinnedSid]);
  const sessionId = session ? session.session_id : null;
  const turnsQ = useQuery({
    queryKey: [...PREFIX, "turns", sessionId],
    queryFn: () => apiTurns(sessionId),
    enabled: Boolean(sessionId),
    staleTime: 0,
    retry: 1,
    refetchOnWindowFocus: false,
    refetchInterval: busy ? busyPollMs : POLL_IDLE_MS,
  });

  useEffect(() => {
    if (lastSessionRef.current !== sessionId) {
      lastSessionRef.current = sessionId;
      setSelectedRid(null);
      setLeftId(null);
      setRightId(null);
    }
  }, [sessionId]);

  const turns = (turnsQ.data && turnsQ.data.turns) || [];
  useEffect(() => {
    if (selectedRid || !turns.length) return;
    setSelectedRid(turns[turns.length - 1].api_request_id);
  }, [turns, selectedRid]);

  const detailQ = useQuery({
    queryKey: [...PREFIX, "request", selectedRid],
    queryFn: () => apiRequest(selectedRid),
    enabled: Boolean(selectedRid),
    staleTime: 0,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  const breakdownQ = useQuery({
    queryKey: [...PREFIX, "breakdown", runtimeId],
    queryFn: () => host.request("session.context_breakdown", { session_id: runtimeId }),
    enabled: Boolean(runtimeId),
    staleTime: 0,
    retry: 0,
    refetchOnWindowFocus: false,
  });

  const attempts = useMemo(() => turns.slice().sort((a, b) => (a.started_at || 0) - (b.started_at || 0)), [turns]);
  const diffQuery = useQuery({
    queryKey: [...PREFIX, "diff", leftId, rightId],
    queryFn: () => apiDiff(leftId, rightId),
    enabled: tab === "diff" && Boolean(leftId) && Boolean(rightId),
    staleTime: STALE_MS,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (tab !== "diff" || attempts.length < 2) return;
    if (!leftId) setLeftId(attempts[0].api_request_id);
    if (!rightId) setRightId(attempts[attempts.length - 1].api_request_id);
  }, [tab, attempts, leftId, rightId]);

  const captureDisabled = Boolean(health) && health.capture_enabled === false;
  const backendMissing = Boolean(healthQ.error) && !health;

  const header = _jsxs("div", { className: "flex flex-wrap items-center justify-between gap-3 pb-3 pt-5", children: [
    _jsxs("div", { className: "flex items-center gap-2", children: [
      _jsx(Codicon, { name: "eye" }),
      _jsx("h1", { className: "text-base font-semibold tracking-tight text-foreground", children: "Context Monitor" }),
    ] }),
    _jsx(SegmentedControl, {
      onChange: (id) => {
        setTab(id);
        try {
          if (CTX) CTX.storage.set("tab", id);
        } catch (error) { /* storage is best-effort */ }
      },
      options: TABS,
      value: tab,
    }),
  ] });

  const notices = [];
  if (backendMissing) {
    notices.push(_jsx(Notice, {
      body: "The dashboard backend route is not reachable for this profile. Enable the plugin and restart the gateway. Live breakdown numbers still work.",
      codicon: "warning",
      title: "Context Monitor backend unavailable",
      tone: "error",
      action: _jsx("code", { children: "hermes plugins enable hermes-context-monitor" }),
    }));
  }
  if (captureDisabled) {
    notices.push(_jsx(Notice, {
      body: "Settings > Plugins > Context Monitor > capture_enabled. Existing captures remain readable.",
      codicon: "warning",
      title: "Capture is disabled",
      action: _jsx(LinkButton, { onClick: () => host.navigate("/settings"), children: "Open settings" }),
    }));
  }
  if (health && health.store && health.store.requests === 0 && !captureDisabled) {
    notices.push(_jsx(Notice, {
      body: "The next turn stores the full request: system prompt with sections, tool schemas, messages, and usage. Stored content stays local and is pattern-redacted before the write.",
      codicon: "info",
      title: "Nothing captured yet",
    }));
  }

  const body = [];
  body.push(_jsx(SectionCard, { title: "Live context", children: _jsx(BreakdownPanel, { breakdown: breakdownQ.data, usage: usage }) }));

  body.push(...notices);
  if (sessionId) {
    body.push(_jsxs(SectionCard, { title: "Captured requests", trailing: _jsx("span", { className: CAPTION, children: sessionId + (pinnedSid ? " (pinned)" : "") }), children:
      turnsQ.error
        ? _jsx(Notice, { body: errorMessage(turnsQ.error), codicon: "warning", title: "Could not load turns", tone: "error" })
        : tab === "timeline"
          ? _jsx(TimelineView, { onSelect: setSelectedRid, selectedId: selectedRid, turns: turns })
          : tab === "sections"
            ? detailQ.data ? _jsx(SectionsView, { detail: detailQ.data }) : _jsx("div", { className: CAPTION, children: "Select an attempt in the Timeline tab." })
            : tab === "tools"
              ? detailQ.data ? _jsx(ToolsView, { detail: detailQ.data }) : _jsx("div", { className: CAPTION, children: "Select an attempt in the Timeline tab." })
              : tab === "messages"
                ? detailQ.data ? _jsx(MessagesView, { detail: detailQ.data }) : _jsx("div", { className: CAPTION, children: "Select an attempt in the Timeline tab." })
                : tab === "raw"
                  ? detailQ.data ? _jsx(RawView, { detail: detailQ.data }) : _jsx("div", { className: CAPTION, children: "Select an attempt in the Timeline tab." })
                  : tab === "diff"
                    ? _jsx(DiffView, { attempts: attempts, diffQuery: diffQuery, leftId: leftId, onLeft: setLeftId, onRight: setRightId, rightId: rightId })
                    : _jsx(SearchView, { onSelect: (rid) => { setSelectedRid(rid); setTab("raw"); } }),
    }));
  } else {
    body.push(_jsxs(SectionCard, { title: "Captured sessions", children: [
      _jsx("div", { className: "pb-2 " + CAPTION, children: "The focused session has no captures. Pick one to browse, or wait for the next turn." }),
      sessionsQ.data
        ? _jsx(SessionBrowser, { onPick: setPinnedSid, sessionsData: sessionsQ.data })
        : _jsx("div", { className: CAPTION, children: "Loading session list..." }),
    ] }));
  }

  return _jsx("div", { className: "flex h-full min-h-0 flex-col overflow-y-auto px-[clamp(1.25rem,4vw,4rem)] pb-8", children: [
    header,
    _jsxs("div", { className: "grid gap-4", children: body }),
    _jsxs("div", { className: "flex items-center justify-between gap-3 pt-4 " + CAPTION, children: [
      _jsx("span", { children: health ? compact((health.store || {}).requests || 0) + " requests, " + compact((health.store || {}).payload_bytes || 0) + " bytes stored locally" : "backend state unknown" }),
      health && health.store && health.store.requests > 0
        ? _jsx(LinkButton, { onClick: () => { if (window.confirm("Wipe all captured context data?")) void apiClear().then(() => queryClient.invalidateQueries({ queryKey: PREFIX })).catch(() => host.notify({ kind: "error", message: "Context Monitor: clear failed." })); }, children: "Clear stored data" })
        : null,
    ] }),
  ] });
}

function findPinned(sessionsData, pinnedSid) {
  const sessions = (sessionsData && sessionsData.sessions) || [];
  for (let i = 0; i < sessions.length; i++) {
    if (sessions[i].session_id === pinnedSid) return sessions[i];
  }
  return null;
}

// -- status bar chip ---------------------------------------------------------

function StatusChip() {
  const usage = useValue(host.state.focusedUsage);
  const pct = usagePercent(usage);
  if (pct === null) return null;
  const rounded = Math.round(pct);
  return _jsxs("button", {
    "aria-label": "Context " + rounded + "% used, open Context Monitor",
    className: "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] text-(--ui-text-secondary) transition-colors hover:bg-(--chrome-action-hover)",
    onClick: () => host.navigate(ROUTE),
    title: "Context " + rounded + "% of window used",
    type: "button",
    children: [_jsx(Codicon, { name: "eye" }), rounded + "%"],
  });
}

// -- registration -------------------------------------------------------------

export default {
  id: ID,
  name: "Context Monitor",
  register(ctx) {
    CTX = ctx;
    ctx.register({ id: "page", area: ROUTES_AREA, data: { path: ROUTE }, render: () => _jsx(ContextMonitorPage, {}) });
    ctx.register({ id: "nav", area: SIDEBAR_NAV_AREA, order: 85, data: { path: ROUTE, label: "Context Monitor", codicon: "eye" } });
    ctx.register({
      id: "open",
      area: PALETTE_AREA,
      data: {
        id: ID + ".open",
        label: "Open Context Monitor",
        keywords: ["context", "tokens", "prompt", "system prompt", "messages", "tools", "diff", "search"],
        run: () => host.navigate(ROUTE),
      },
    });
    ctx.register({ id: "statusbar", area: STATUSBAR_AREAS.right, order: 130, render: () => _jsx(StatusChip, {}) });
  },
};

// Test surface for the node harness. The host reads `default` only; these
// exports exist so tests/js/run.mjs can exercise the pure logic and shallow
// components without a React runtime.
export const __test = {
  BreakdownPanel,
  ContextMonitorPage,
  StatusChip,
  compact,
  estTokens,
  fmtDuration,
  groupTurns,
  messageChars,
  qs,
  resolveSession,
  sessionIdShape,
  toolDescription,
  toolName,
  toolParameters,
  usagePercent,
};