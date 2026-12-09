/**
 * Context Monitor - desktop UI.
 *
 * One page, no tabs, no nested dropdowns. The page opens on the last active
 * captured session. The attempts panel carries the session, the at-a-glance
 * answer for the newest attempt, and a flat list of attempt rows. Below it,
 * panels share the space in a grid: system prompt sections, tools sent,
 * messages, compactions, and the raw capture. Search sits under the grid.
 * Panels are not dropdowns. Rows show their facts; clicking a row previews
 * the item inside the same panel.
 *
 * Session selection uses the conversation title when the host exposes one
 * (host.listPersistedSessions), with the session id as the secondary label.
 * Selects carry explicit theme colors: the desktop shell pins color-scheme
 * to light, so native select popups do not follow the app dark theme.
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
const TITLES_STALE_MS = 300000;
const TITLES_LIMIT = 200;

let CTX = null;

const CAPTION = "text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)";
const TEXT = "text-[length:var(--conversation-text-font-size)] text-foreground";
const PRE_CLASS = "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-(--ui-bg-tertiary) p-2 text-[0.75rem]";
// Hover only on rows that are buttons. Static rows use ROW_PLAIN.
const ROW_CLASS = "flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-(--chrome-action-hover)";
const ROW_PLAIN = "flex items-center gap-2 rounded px-2 py-1.5 text-left";
const BLOCK_CLASS = "rounded-md border border-(--border)";
// Native selects render their popup with the OS color scheme, which the app
// does not flip in dark mode. Explicit theme colors on select and options
// keep both readable.
const SELECT_CLASS = "rounded border border-(--border) bg-(--ui-bg-input) px-1.5 py-1 text-xs text-foreground";
const OPTION_CLASS = "bg-(--ui-bg-input) text-foreground";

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

function apiCompactions(sessionId) {
  return CTX.rest("/sessions/" + encodeURIComponent(sessionId) + "/compactions", { timeoutMs: REST_TIMEOUT_MS });
}

function apiRequest(rid) {
  return CTX.rest("/requests/" + encodeURIComponent(rid), { timeoutMs: REST_TIMEOUT_MS });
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
 *  suffix on the last id segment, else null. */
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

/** session_id -> title from the host's persisted session list. Public SDK
 *  surface; older hosts may not expose it, so the map can stay empty. */
function titleMap(persistedData) {
  const rows = (persistedData && persistedData.sessions) || [];
  const map = {};
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row && row.id && typeof row.title === "string" && row.title) {
      map[row.id] = row.title;
    }
  }
  return map;
}

/** Exact id first, then suffix on the last segment. Null when unknown. */
function titleFor(map, sessionId) {
  if (!map || !sessionId) return null;
  if (map[sessionId]) return map[sessionId];
  const want = lastSegment(sessionId);
  if (!want) return null;
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    if (lastSegment(keys[i]) === want) return map[keys[i]];
  }
  return null;
}

/** Display label for a session: title first, then the last id segment, then
 *  the full id. The label never needs to be the raw id when a title exists. */
function sessionLabel(titles, ids) {
  let i;
  for (i = 0; i < ids.length; i++) {
    const title = titleFor(titles, ids[i]);
    if (title) return title;
  }
  for (i = 0; i < ids.length; i++) {
    if (ids[i]) return lastSegment(ids[i]) || ids[i];
  }
  return null;
}

function findPinned(sessionsData, pinnedSid) {
  const sessions = (sessionsData && sessionsData.sessions) || [];
  for (let i = 0; i < sessions.length; i++) {
    if (sessions[i].session_id === pinnedSid) return sessions[i];
  }
  return null;
}

function childMap(sessionsData) {
  const links = (sessionsData && sessionsData.links) || [];
  const map = {};
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    if (link.child_session_id) map[link.child_session_id] = link.parent_session_id || "";
  }
  return map;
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

/** One panel on the page: title bar plus content that fills the panel.
 *  Panels are not dropdowns. Content stays visible and scrolls inside its
 *  own bounds, so a tall panel never forces a page scroll. */
function Panel(props) {
  return _jsxs("section", { className: BLOCK_CLASS + " flex min-w-0 flex-col", children: [
    _jsxs("div", { className: "flex items-center gap-2 border-b border-(--border) px-3 py-1.5", children: [
      _jsx(Codicon, { name: props.icon }),
      _jsx("span", { className: "min-w-0 flex-1 truncate text-sm font-semibold text-foreground", children: props.title }),
      props.trailing ? _jsx("span", { className: "shrink-0 " + CAPTION, children: props.trailing }) : null,
    ] }),
    _jsx("div", { className: "min-w-0 flex-1 p-2", children: props.children }),
  ] });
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

// -- live strip --------------------------------------------------------------

/** One small panel for the focused session's live numbers. The label names
 *  the session by title when the host exposes one. */
function LiveStrip(props) {
  const breakdown = props.breakdown;
  const usage = props.usage;
  const pct = usagePercent(usage);
  const shownPct = pct !== null
    ? Math.round(pct)
    : (breakdown && typeof breakdown.context_percent === "number" ? Math.round(breakdown.context_percent) : null);
  if (!breakdown && shownPct === null) {
    return _jsx("div", {
      className: BLOCK_CLASS + " px-3 py-2 " + CAPTION,
      children: "Live context: the focused session" +
        (props.sessionLabel ? " " + props.sessionLabel : "") +
        " has no live numbers yet. Numbers arrive once a turn has run.",
    });
  }
  const used = breakdown ? breakdown.context_used : (usage && usage.context_used);
  const max = breakdown ? breakdown.context_max : (usage && usage.context_max);
  const model = (breakdown && breakdown.model) || (usage && usage.model) || "-";
  return _jsx("div", { className: BLOCK_CLASS + " flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2", children: [
    _jsx("span", { className: "text-sm font-semibold text-foreground", children: "Live context" }),
    _jsx("span", { className: CAPTION, children: props.sessionLabel ? "focused: " + props.sessionLabel : "focused session unknown" }),
    _jsx("span", { className: CAPTION, children: shownPct === null ? "-" : shownPct + "%" + (max ? " of " + compact(max) : "") + " window" }),
    _jsx("span", { className: CAPTION, children: compact(used || 0) + " tok used" }),
    _jsx("span", { className: CAPTION, children: model }),
  ] });
}

// -- attempts ----------------------------------------------------------------

/** The attempts panel: the session it belongs to, the at-a-glance answer for
 *  the selected attempt, and a flat list of attempt rows. Every row carries
 *  its facts inline. Clicking a row selects it and the panels below show what
 *  that attempt sent. The row list scrolls inside the panel. */
function AttemptsPanel(props) {
  const turns = props.turns || [];
  const session = props.session || {};
  const sessionTitle = titleFor(props.titles, session.session_id);
  return _jsx(Panel, {
    icon: "history",
    title: sessionTitle || "Captured session",
    trailing: turns.length ? turns.length + " attempts" : "none",
    children: _jsxs("div", { className: "grid gap-1.5", children: [
      _jsxs("div", { className: "flex flex-wrap items-baseline gap-x-2 " + CAPTION, children: [
        _jsx("span", { children: session.session_id || "" }),
        session.childOf ? _jsx("span", { children: "child of " + session.childOf }) : null,
        typeof session.request_count === "number"
          ? _jsx("span", { children: compact(session.request_count) + " requests · last " + fmtAt(session.last_activity) })
          : null,
      ] }),
      _jsx(SentSummary, { detail: props.detail }),
      turns.length
        ? _jsx("div", { className: "grid max-h-64 gap-0.5 overflow-y-auto", children: turns.map((turn) => {
            const selected = props.selectedId === turn.api_request_id;
            return _jsxs("button", {
              className: ROW_CLASS + (selected ? " bg-(--chrome-action-hover)" : ""),
              onClick: () => props.onSelect(turn.api_request_id),
              type: "button",
              children: [
                _jsx("span", { className: "w-24 shrink-0 " + CAPTION, children: fmtAt(turn.started_at) }),
                _jsx("span", { className: "w-8 shrink-0 " + CAPTION, children: "#" + (turn.api_call_count || 0) }),
                _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: turn.model || "-" }),
                _jsx("span", { className: CAPTION, children: turn.status || "" }),
                typeof turn.tool_count === "number" ? _jsx("span", { className: CAPTION, children: turn.tool_count + " tools" }) : null,
                typeof turn.message_count === "number" ? _jsx("span", { className: CAPTION, children: turn.message_count + " msgs" }) : null,
                turn.finish_reason ? _jsx("span", { className: CAPTION, children: turn.finish_reason }) : null,
                _jsx("span", { className: CAPTION, children: fmtDuration(turn.duration_ms) }),
              ],
            }, turn.api_request_id);
          }) })
        : _jsx("div", { className: CAPTION, children: "No captured requests for this session yet." }),
    ] }),
  });
}

// -- at a glance -------------------------------------------------------------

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

/** The one-row answer to "what is actually sent to the model", inside the
 *  attempts panel. The newest attempt is the default, so the row reads
 *  without any selection. The call number names which attempt it describes. */
function SentSummary(props) {
  const detail = props.detail;
  if (!detail) {
    return _jsx("div", { className: CAPTION, children: "Loading capture..." });
  }
  const tools = detail.tools || [];
  const messages = detail.messages || [];
  const promptChars = (detail.system_prompt || "").length;
  const inputTokens = typeof detail.approx_input_tokens === "number" && isFinite(detail.approx_input_tokens)
    ? detail.approx_input_tokens
    : null;
  const names = [];
  for (let i = 0; i < tools.length && names.length < 3; i++) {
    const name = toolName(tools[i]);
    if (name) names.push(name);
  }
  const bits = [
    tools.length + (tools.length === 1 ? " tool" : " tools") +
      (names.length ? " (" + names.join(", ") + (tools.length > names.length ? ", ..." : "") + ")" : ""),
    messages.length + (messages.length === 1 ? " message" : " messages"),
    "~" + compact(promptChars) + " chars prompt (~" + compact(estTokens(promptChars)) + " tok est.)",
  ];
  if (inputTokens !== null) bits.push("~" + compact(inputTokens) + " tok input (host estimate)");
  if (detail.model) bits.push(detail.model);
  if (detail.status) bits.push(detail.status);
  const callNumber = typeof detail.api_call_count === "number" ? "#" + detail.api_call_count : null;
  return _jsxs("div", { className: "flex flex-wrap gap-x-2 gap-y-1 " + CAPTION, children: [
    _jsx("span", {
      className: "text-(--ui-text-secondary)",
      children: callNumber ? callNumber + " sent to the model:" : "Sent to the model:",
    }),
  ].concat(bits.map((bit) => _jsx("span", { children: bit }, bit))) });
}

// -- panels ------------------------------------------------------------------

function sectionKey(section) {
  return (section.label || "") + ":" + (section.start || 0);
}

/** System prompt sections. Flat rows with sizes. Clicking a row previews the
 *  section text inside the same panel. No nested dropdowns. */
function SectionsPanel(props) {
  const sections = (props.detail && props.detail.sections) || [];
  const [selectedKey, setSelectedKey] = useState(null);
  let totalChars = 0;
  for (let i = 0; i < sections.length; i++) {
    totalChars += Math.max(0, (sections[i].end || 0) - (sections[i].start || 0));
  }
  let selected = null;
  for (let i = 0; i < sections.length; i++) {
    if (sectionKey(sections[i]) === selectedKey) selected = sections[i];
  }
  return _jsx(Panel, {
    icon: "file",
    title: "System prompt sections",
    trailing: sections.length ? sections.length + " sections · ~" + compact(estTokens(totalChars)) + " tok est." : "none",
    children: sections.length
      ? _jsxs("div", { className: "grid gap-1.5", children: [
          _jsx("div", { className: "grid max-h-56 gap-0.5 overflow-y-auto", children: sections.map((section) => {
            const chars = Math.max(0, (section.end || 0) - (section.start || 0));
            const key = sectionKey(section);
            return _jsxs("button", {
              className: ROW_CLASS + (key === selectedKey ? " bg-(--chrome-action-hover)" : ""),
              onClick: () => setSelectedKey(key === selectedKey ? null : key),
              type: "button",
              children: [
                _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: section.label }),
                _jsx("span", { className: CAPTION, children: compact(chars) + " chars" }),
                _jsx("span", { className: CAPTION, children: "~" + compact(estTokens(chars)) + " tok" }),
              ],
            }, key);
          }) }),
          selected ? _jsx("pre", { className: PRE_CLASS, children: selected.text }) : null,
        ] })
      : _jsx("div", { className: CAPTION, children: "No classified sections in this capture." }),
  });
}

/** Tool schemas sent. Flat rows with name, description size, and parameter
 *  count. Clicking a row previews the full schema in the same panel. */
function ToolsPanel(props) {
  const tools = (props.detail && props.detail.tools) || [];
  const [selectedKey, setSelectedKey] = useState(null);
  let selected = null;
  for (let i = 0; i < tools.length; i++) {
    if (toolName(tools[i]) === selectedKey) selected = tools[i];
  }
  return _jsx(Panel, {
    icon: "wrench",
    title: "Tools sent",
    trailing: tools.length ? String(tools.length) : "none",
    children: tools.length
      ? _jsxs("div", { className: "grid gap-1.5", children: [
          _jsx("div", { className: "grid max-h-56 gap-0.5 overflow-y-auto", children: tools.map((tool) => {
            const parameters = toolParameters(tool);
            const propertyCount = parameters && parameters.properties ? Object.keys(parameters.properties).length : 0;
            const key = toolName(tool) || "(unnamed)";
            return _jsxs("button", {
              className: ROW_CLASS + (key === selectedKey ? " bg-(--chrome-action-hover)" : ""),
              onClick: () => setSelectedKey(key === selectedKey ? null : key),
              type: "button",
              children: [
                _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: key }),
                _jsx("span", { className: CAPTION, children: compact(toolDescription(tool).length) + " chars" }),
                _jsx("span", { className: CAPTION, children: propertyCount + " params" }),
              ],
            }, key);
          }) }),
          selected ? _jsx("pre", { className: PRE_CLASS, children: JSON.stringify(selected, null, 2) }) : null,
        ] })
      : _jsx("div", { className: CAPTION, children: "No tool schemas in this capture." }),
  });
}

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

/** Messages in the request. Flat rows with role, size, and tool-call count.
 *  Clicking a row previews the message content in the same panel. */
function MessagesPanel(props) {
  const messages = (props.detail && props.detail.messages) || [];
  const [selectedKey, setSelectedKey] = useState(null);
  let selected = null;
  let selectedIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    if (String(i) === selectedKey) {
      selected = messages[i];
      selectedIndex = i;
    }
  }
  return _jsx(Panel, {
    icon: "person",
    title: "Messages",
    trailing: messages.length ? String(messages.length) : "none",
    children: messages.length
      ? _jsxs("div", { className: "grid gap-1.5", children: [
          _jsx("div", { className: "grid max-h-56 gap-0.5 overflow-y-auto", children: messages.map((message, index) => {
            const key = String(index);
            const toolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
            return _jsxs("button", {
              className: ROW_CLASS + (key === selectedKey ? " bg-(--chrome-action-hover)" : ""),
              onClick: () => setSelectedKey(key === selectedKey ? null : key),
              type: "button",
              children: [
                _jsx("span", { className: "w-8 shrink-0 " + CAPTION, children: "#" + index }),
                _jsx(Codicon, { name: message && message.role === "assistant" ? "rocket" : message && message.role === "tool" ? "beaker" : "person" }),
                _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: (message && message.role) || "?" }),
                toolCalls ? _jsx("span", { className: CAPTION, children: toolCalls + " tool calls" }) : null,
                _jsx("span", { className: CAPTION, children: compact(messageChars(message)) + " chars" }),
              ],
            }, key);
          }) }),
          selected ? _jsxs("div", { className: "grid gap-1", children: [
            _jsx("div", { className: CAPTION, children: selectedIndex >= 0 ? "Message #" + selectedIndex : "" }),
            _jsx("pre", { className: PRE_CLASS, children: messageText(selected) }),
          ] }) : null,
        ] })
      : _jsx("div", { className: CAPTION, children: "No messages in this capture." }),
  });
}

/** Compaction events for the selected session. Each row names what was
 *  compacted and what was lost: tokens before and after, messages removed.
 *  The source is the host's post_compaction hook. */
function CompactionsPanel(props) {
  const data = props.compactionsQ && props.compactionsQ.data;
  const rows = (data && data.compactions) || [];
  return _jsx(Panel, {
    icon: "archive",
    title: "Compactions",
    trailing: rows.length ? String(rows.length) : "none",
    children: rows.length
      ? _jsx("div", { className: "grid max-h-56 gap-0.5 overflow-y-auto", children: rows.map((row) => _jsxs("div", { className: ROW_PLAIN, children: [
          _jsx("span", { className: "w-24 shrink-0 " + CAPTION, children: fmtAt(row.at) }),
          _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: [
            row.kind || "compaction",
            row.reason ? " · " + row.reason : "",
          ].join("") }),
          _jsx("span", { className: CAPTION, children: typeof row.before_tokens === "number"
            ? compact(row.before_tokens) + " → " + (typeof row.after_tokens === "number" ? compact(row.after_tokens) : "?") + " tok"
            : "tokens unknown" }),
          typeof row.messages_removed === "number"
            ? _jsx("span", { className: CAPTION, children: row.messages_removed + " msgs removed" })
            : null,
        ] }, row.id)) })
      : _jsx("div", { className: CAPTION, children: "No compactions recorded for this session." }),
  });
}

/** The raw capture: the full stored record as JSON. Bounded scroll. */
function RawPanel(props) {
  return _jsx(Panel, {
    icon: "code",
    title: "Raw capture",
    trailing: props.detail ? "JSON" : "none",
    children: props.detail
      ? _jsx("pre", { className: PRE_CLASS, children: JSON.stringify(props.detail, null, 2) })
      : _jsx("div", { className: CAPTION, children: "No capture selected." }),
  });
}

/** Full-text search across retained captures. Results select a session and
 *  attempt on the page. */
function SearchPanel(props) {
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
  return _jsx(Panel, {
    icon: "search",
    title: "Search retained captures",
    trailing: "full text",
    children: _jsxs("div", { className: "grid gap-2", children: [
      _jsxs("form", {
        className: "flex items-center gap-2",
        onSubmit: (event) => {
          event.preventDefault();
          setSubmitted(query.trim());
        },
        children: [
          _jsx("input", {
            className: "min-w-0 flex-1 rounded border border-(--border) bg-(--ui-bg-input) px-2 py-1.5 text-sm text-foreground",
            onChange: (event) => setQuery(event.target.value),
            placeholder: "Search retained captures",
            type: "text",
            value: query,
          }),
          _jsx("button", { className: "rounded border border-(--border) px-2 py-1.5 text-xs text-foreground hover:bg-(--chrome-action-hover)", type: "submit", children: "Search" }),
        ],
      }),
      searchQ.data
        ? _jsx("div", { className: "grid max-h-56 gap-1 overflow-y-auto", children: searchQ.data.results.map((result) => _jsxs("button", {
            className: ROW_CLASS,
            onClick: () => props.onSelect(result),
            type: "button",
            children: [
              _jsx(Codicon, { name: "search" }),
              _jsx("span", { className: "min-w-0 flex-1 truncate " + TEXT, children: titleFor(props.titles, result.session_id) || result.session_id }),
              _jsx("span", { className: CAPTION, children: [result.model || "-", result.status || ""].join(" / ") }),
              _jsx("span", { className: CAPTION, children: compact(result.message_count) + " msg, " + compact(result.tool_count) + " tools" }),
              _jsx("span", { className: CAPTION, children: fmtAt(result.started_at) }),
            ],
          }, result.api_request_id)) })
        : null,
      searchQ.error ? _jsx(Notice, { body: errorMessage(searchQ.error), codicon: "warning", title: "Search failed", tone: "error" }) : null,
      submitted && searchQ.data && searchQ.data.count === 0
        ? _jsx("div", { className: CAPTION, children: "No captures match this query within retention." })
        : null,
    ] }),
  });
}

// -- page --------------------------------------------------------------------

function sessionOptionLabel(session, titles, focusedSessionId, children) {
  const title = titleFor(titles, session.session_id);
  let label = title ? title + " · " + lastSegment(session.session_id) : session.session_id;
  if (focusedSessionId && focusedSessionId === session.session_id) label += " · focused";
  if (children[session.session_id]) label += " · child";
  return label;
}

function ContextMonitorPage() {
  const queryClient = useQueryClient();
  const busy = useValue(host.state.busy);
  const runtimeId = useValue(host.state.focusedSessionId);
  const storedId = useValue(host.state.focusedStoredSessionId);
  const usage = useValue(host.state.focusedUsage);
  const profile = useValue(host.state.focusedSessionProfile) || useValue(host.state.profile) || "";
  const [selectedRid, setSelectedRid] = useState(null);
  const [pinnedSid, setPinnedSid] = useState(null);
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
  const titlesQ = useQuery({
    queryKey: [...PREFIX, "titles", profile],
    queryFn: () => {
      if (typeof host.listPersistedSessions !== "function") return { sessions: [] };
      return host.listPersistedSessions(null, { profile: profile, limit: TITLES_LIMIT });
    },
    enabled: Boolean(profile),
    staleTime: TITLES_STALE_MS,
    retry: 0,
    refetchOnWindowFocus: false,
  });
  const titles = useMemo(() => titleMap(titlesQ.data), [titlesQ.data]);

  // Default selection: the last active captured session (the store sorts by
  // last_activity descending). An explicit pick from the selector pins.
  const sessions = (sessionsQ.data && sessionsQ.data.sessions) || [];
  const session = pinnedSid ? findPinned(sessionsQ.data, pinnedSid) : (sessions.length ? sessions[0] : null);
  const sessionId = session ? session.session_id : null;
  const children = childMap(sessionsQ.data);
  const focusedSession = resolveSession(sessionsQ.data, runtimeId, storedId);
  const focusedLabel = sessionLabel(titles, [runtimeId, storedId, focusedSession && focusedSession.session_id]);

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
    }
  }, [sessionId]);

  const turns = (turnsQ.data && turnsQ.data.turns) || [];
  // The newest attempt is the default selection. An explicit pick wins while
  // it belongs to the selected session.
  const ridInTurns = selectedRid && turns.some((turn) => turn.api_request_id === selectedRid);
  const effectiveRid = ridInTurns ? selectedRid : (turns.length ? turns[turns.length - 1].api_request_id : null);
  const detailQ = useQuery({
    queryKey: [...PREFIX, "request", effectiveRid],
    queryFn: () => apiRequest(effectiveRid),
    enabled: Boolean(effectiveRid),
    staleTime: 0,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  const compactionsQ = useQuery({
    queryKey: [...PREFIX, "compactions", sessionId],
    queryFn: () => apiCompactions(sessionId),
    enabled: Boolean(sessionId),
    staleTime: STALE_MS,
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

  const captureDisabled = Boolean(health) && health.capture_enabled === false;
  const backendMissing = Boolean(healthQ.error) && !health;

  // Left-aligned only. The window controls sit top-right, so the header keeps
  // the right edge clear.
  const header = _jsxs("div", { className: "flex flex-wrap items-center gap-2 pb-3 pt-5", children: [
    _jsx(Codicon, { name: "eye" }),
    _jsx("h1", { className: "text-base font-semibold tracking-tight text-foreground", children: "Context Monitor" }),
    sessions.length
      ? _jsx("select", {
          className: "max-w-[20rem] " + SELECT_CLASS,
          onChange: (event) => setPinnedSid(event.target.value),
          value: sessionId || "",
          children: sessions.map((entry) => _jsx("option", {
            className: OPTION_CLASS,
            value: entry.session_id,
            children: sessionOptionLabel(entry, titles, focusedSession ? focusedSession.session_id : null, children),
          }, entry.session_id)),
        })
      : null,
    pinnedSid
      ? _jsx(LinkButton, { onClick: () => setPinnedSid(null), title: "Stop pinning and follow the last active session", children: "Follow last active" })
      : null,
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
  body.push(_jsx(LiveStrip, { breakdown: breakdownQ.data, sessionLabel: focusedLabel, usage: usage }));
  body.push(...notices);

  if (session) {
    body.push(_jsx(AttemptsPanel, {
      detail: detailQ.data,
      onSelect: setSelectedRid,
      selectedId: effectiveRid,
      session: {
        childOf: children[session.session_id] || null,
        last_activity: session.last_activity,
        request_count: session.request_count,
        session_id: session.session_id,
      },
      titles: titles,
      turns: turns,
    }));
    // Panels share the space: two columns on wide screens, one column when
    // narrow. Raw capture spans both columns.
    body.push(_jsxs("div", { className: "grid min-w-0 gap-3 md:grid-cols-2", children: [
      _jsx(SectionsPanel, { detail: detailQ.data }),
      _jsx(ToolsPanel, { detail: detailQ.data }),
      _jsx(MessagesPanel, { detail: detailQ.data }),
      _jsx(CompactionsPanel, { compactionsQ: compactionsQ }),
      _jsx("div", { className: "min-w-0 md:col-span-2", children: _jsx(RawPanel, { detail: detailQ.data }) }),
    ] }));
  } else if (sessionsQ.data) {
    body.push(_jsx("div", { className: BLOCK_CLASS + " px-3 py-2 " + CAPTION, children: "No captured sessions yet. The next turn stores the full request." }));
  } else {
    body.push(_jsx("div", { className: CAPTION, children: "Loading session list..." }));
  }

  body.push(_jsx(SearchPanel, {
    onSelect: (result) => {
      setPinnedSid(result.session_id);
      setSelectedRid(result.api_request_id);
    },
    titles: titles,
  }));

  // A readable measure on wide monitors: the content column is capped and
  // centered, and every panel fills that column.
  return _jsx("div", { className: "flex h-full min-h-0 flex-col overflow-y-auto overflow-x-hidden", children: [
    _jsxs("div", { className: "mx-auto w-full max-w-5xl px-4 pb-8", children: [
      header,
      _jsxs("div", { className: "grid gap-3", children: body }),
      _jsxs("div", { className: "flex items-center justify-between gap-3 pt-4 " + CAPTION, children: [
        _jsx("span", { children: health ? compact((health.store || {}).requests || 0) + " requests, " + compact((health.store || {}).payload_bytes || 0) + " bytes stored locally" : "backend state unknown" }),
        health && health.store && health.store.requests > 0
          ? _jsx(LinkButton, { onClick: () => { if (window.confirm("Wipe all captured context data?")) void apiClear().then(() => queryClient.invalidateQueries({ queryKey: PREFIX })).catch(() => host.notify({ kind: "error", message: "Context Monitor: clear failed." })); }, children: "Clear stored data" })
          : null,
      ] }),
    ] }),
  ] });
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
        keywords: ["context", "tokens", "prompt", "system prompt", "messages", "tools", "compaction", "search"],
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
  AttemptsPanel,
  CompactionsPanel,
  ContextMonitorPage,
  LiveStrip,
  MessagesPanel,
  RawPanel,
  SearchPanel,
  SentSummary,
  SectionsPanel,
  StatusChip,
  ToolsPanel,
  childMap,
  compact,
  estTokens,
  fmtDuration,
  messageChars,
  qs,
  resolveSession,
  sessionIdShape,
  sessionLabel,
  titleFor,
  titleMap,
  toolDescription,
  toolName,
  toolParameters,
  usagePercent,
};