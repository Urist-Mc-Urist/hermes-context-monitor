// Snapshot harness: renders desktop/plugin.js to a static HTML page.
//
// Usage: node tests/js/snapshot.mjs [outFile]
// Default output: <tmpdir>/ctxmon-preview.html. The page carries canned query
// data so the layout can be measured in a browser without the desktop app.
// It copies plugin.js next to the stub node_modules, renders through the
// __test surface, then removes the copy.
//
// Canned data: 12 attempts, 7 sections, 8 tools, 12 messages, 1 compaction.

import { writeFileSync, copyFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2] || join(tmpdir(), 'ctxmon-preview.html');
const SRC = join(HERE, '..', '..', 'desktop', 'plugin.js');
const COPY = join(HERE, 'plugin.js');

const SID = '20261209_023803_4a0d97';
const CHILD_SID = 'bg_deadbeefcafe';
const MODEL = 'qwen4-35b-a3b';

// Split a request's char budget into the frozen breakdown categories so the
// usage bar renders a plausible mix. The prompt segment carries the whole
// system prompt; memory folds into it on the UI side.
function breakdownFor(chars) {
  const system = Math.round(chars * 0.45);
  const memory = Math.round(chars * 0.08);
  const promptOther = Math.round(chars * 0.12);
  const tools = Math.round(chars * 0.15);
  const user = Math.round(chars * 0.08);
  const assistant = Math.round(chars * 0.06);
  const tool = Math.round(chars * 0.06);
  const other = chars - (system + memory + promptOther + tools + user + assistant + tool);
  return {
    system_chars: system,
    memory_chars: memory,
    prompt_other_chars: promptOther,
    tools_chars: tools,
    user_chars: user,
    assistant_chars: assistant,
    tool_chars: tool,
    other_chars: other > 0 ? other : 0,
  };
}

function buildTurns() {
  const turns = [];
  const base = 1767955200;
  let chars = 42000;
  let toks = 10500;
  for (let i = 1; i <= 12; i++) {
    chars += 9000 + i * 700;
    toks += 2200 + i * 260;
    const turn = {
      api_request_id: 'r' + i,
      turn_id: 't' + Math.ceil(i / 2),
      api_call_count: i,
      retry_count: 0,
      status: i === 7 ? 'error' : 'ok',
      started_at: base + i * 340,
      ended_at: base + i * 340 + 1.2,
      duration_ms: 420 + i * 130 + (i === 7 ? 4000 : 0),
      model: MODEL,
      finish_reason: i === 7 ? null : 'stop',
      message_count: 8 + i * 3,
      tool_count: 24,
      request_char_count: chars,
      approx_input_tokens: toks,
      breakdown: breakdownFor(chars),
      usage: { prompt_tokens: Math.round(chars / 4), completion_tokens: 200 + i * 12 },
    };
    if (i === 3) turn.aux_task = 'compression';
    if (i === 11) turn.aux_task = 'title_generation';
    turns.push(turn);
  }
  return turns;
}

const turns = buildTurns();
const lastTurn = turns[turns.length - 1];

const sections = [
  { label: 'identity', start: 0, end: 3200, text: 'You are Hermes, a coding agent.\n' },
  { label: 'project context', start: 3200, end: 11600, text: '# Project Context\nRules and context.\n' },
  { label: 'skills index', start: 11600, end: 17700, text: '<available_skills>\nrows\n</available_skills>\n' },
  { label: 'memory', start: 17700, end: 20100, text: 'MEMORY (your personal notes)\nnotes\n' },
  { label: 'user profile', start: 20100, end: 21200, text: 'USER PROFILE (who the user is)\nprofile\n' },
  { label: 'runtime environment', start: 21200, end: 23100, text: '# Hermes runtime environment\nHost: Linux.\n' },
  { label: 'unclassified', start: 23100, end: 23500, text: 'Trailing tail block.\n' },
];

const toolSpec = [
  ['browser_exec', 900, 14], ['read_file', 260, 6], ['write_file', 180, 4],
  ['patch', 420, 8], ['search_files', 240, 7], ['terminal', 380, 9],
  ['web_search', 200, 5], ['delegate_task', 520, 10],
];
const tools = toolSpec.map(function (row) {
  const properties = {};
  for (let i = 0; i < row[2]; i++) properties['p' + i] = { type: 'string' };
  return {
    name: row[0],
    description: 'x'.repeat(row[1]),
    parameters: { type: 'object', properties: properties, required: ['p0'] },
  };
});

const roles = ['user', 'assistant', 'tool', 'user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'user'];
const messages = roles.map(function (role, i) {
  return {
    role: role,
    content: role === 'tool'
      ? [{ type: 'tool_result', tool_use_id: 'tu_' + i, content: 'result payload '.repeat(20 + i * 4) }]
      : 'message body '.repeat(12 + i * 3),
    tool_calls: role === 'assistant' && i === 6 ? [{ id: 'tu_6' }] : undefined,
  };
});

const detail = {
  api_request_id: 'r12',
  session_id: SID,
  model: MODEL,
  status: 'ok',
  started_at: lastTurn.started_at,
  duration_ms: lastTurn.duration_ms,
  approx_input_tokens: lastTurn.approx_input_tokens,
  usage: { prompt_tokens: lastTurn.approx_input_tokens, completion_tokens: 320 },
  sections: sections,
  tools: tools,
  messages: messages,
  body: { temperature: 0.2, max_tokens: 8192, stream: true },
};

globalThis.__CTXMON_QUERIES = {
  'hermes-context-monitor:health': {
    data: { capture_enabled: true, redact_enabled: true, refetch_busy_ms: 5000, store: { requests: 47, payload_bytes: 12400000 } },
    error: null,
  },
  'hermes-context-monitor:sessions': {
    data: {
      sessions: [
        { session_id: SID, request_count: 47, first_seen: 1767955000, last_activity: lastTurn.started_at,
          parent_session_id: null, child_subagent_id: null, child_role: null,
          children: [CHILD_SID], lineage: [SID] },
        { session_id: CHILD_SID, request_count: 3, first_seen: 1767956000, last_activity: 1767956100,
          parent_session_id: SID, child_subagent_id: 'sa-0-demo0001', child_role: 'leaf',
          children: [], lineage: [CHILD_SID] },
      ],
      links: [{ parent_session_id: SID, child_session_id: CHILD_SID }],
    },
    error: null,
  },
  'hermes-context-monitor:titles:default': {
    data: { sessions: [{ id: SID, title: 'UI redesign review session' }] },
    error: null,
  },
  ['hermes-context-monitor:turns:' + SID]: { data: { session_id: SID, turns: turns }, error: null },
  'hermes-context-monitor:request:r12': { data: detail, error: null },
  ['hermes-context-monitor:compactions:' + SID]: {
    data: { session_id: SID, compactions: [
      { id: 1, at: 1767956400, kind: 'proactive', reason: 'token_threshold', before_tokens: 90000, after_tokens: 30000, messages_removed: 12,
        before: { api_request_id: 'r6', session_id: SID, index: 6 },
        after: { api_request_id: 'r7', session_id: CHILD_SID, index: 1 },
        compression: { api_request_id: 'aux-3f2a', session_id: '', index: 3 } },
      { id: 2, at: 1767956800, kind: 'summarize', reason: 'manual', before_tokens: 60000, after_tokens: 25000, messages_removed: 8,
        before: { api_request_id: 'r8', session_id: SID, index: 8 },
        after: null,
        compression: null },
    ] },
    error: null,
  },
  ['hermes-context-monitor:breakdown:' + SID]: {
    data: { context_used: 45000, context_max: 200000, context_percent: 22, model: MODEL },
    error: null,
  },
};

async function main() {
  const mod = await import(join(HERE, 'plugin.js'));
  const plugin = mod.default;
  const test = mod.__test;
  const sdk = await import('@hermes/plugin-sdk');

  plugin.register({
    register: function () {},
    storage: { get: function () { return undefined; }, set: function () {} },
    socket: function () { return function () {}; },
    rest: async function () { return {}; },
  });
  sdk.host.state.busy.set(false);
  sdk.host.state.focusedSessionId.set(SID);
  sdk.host.state.focusedStoredSessionId.set(SID);
  sdk.host.state.focusedSessionProfile.set('default');
  sdk.host.state.focusedUsage.set({ context_percent: 22, context_used: 45000, context_max: 200000 });

  const components = {
    AttemptsPanel: test.AttemptsPanel,
    CompactionDetail: test.CompactionDetail,
    CompactionLink: test.CompactionLink,
    CompactionsPanel: test.CompactionsPanel,
    Kpi: test.Kpi,
    LinkButton: test.LinkButton,
    MessageDiffRow: test.MessageDiffRow,
    MessagesPanel: test.MessagesPanel,
    Notice: test.Notice,
    Panel: test.Panel,
    RawPanel: test.RawPanel,
    RowRibbon: test.RowRibbon,
    SearchPanel: test.SearchPanel,
    SectionsPanel: test.SectionsPanel,
    SegmentBar: test.SegmentBar,
    SessionPicker: test.SessionPicker,
    SummaryBand: test.SummaryBand,
    ToolsPanel: test.ToolsPanel,
    UsageBar: test.UsageBar,
  };

  function esc(value) {
    return String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function styleString(style) {
    const keys = Object.keys(style);
    const parts = [];
    for (let i = 0; i < keys.length; i++) {
      parts.push(keys[i].replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase(); }) + ': ' + style[keys[i]]);
    }
    return parts.join('; ');
  }
  function attrString(props, selectValue) {
    const out = [];
    const keys = Object.keys(props);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === 'children' || key === 'key' || key === 'ref') continue;
      const value = props[key];
      if (typeof value === 'function') continue;
      if (key === 'className') { out.push('class="' + esc(value) + '"'); continue; }
      if (key === 'style' && value && typeof value === 'object') { out.push('style="' + esc(styleString(value)) + '"'); continue; }
      if (value === true) { out.push(key); continue; }
      if (value === false || value === null || value === undefined) continue;
      out.push(key + '="' + esc(value) + '"');
    }
    if (selectValue !== undefined && props.value === selectValue) out.push('selected');
    return out.length ? ' ' + out.join(' ') : '';
  }
  function render(node, selectValue) {
    if (node === null || node === undefined || node === false || node === true) return '';
    if (typeof node === 'string' || typeof node === 'number') return esc(node);
    if (Array.isArray(node)) return node.map(function (item) { return render(item, selectValue); }).join('');
    if (typeof node !== 'object' || !node.type) return '';
    const type = node.type;
    if (type === 'Codicon') {
      return '<span class="ctxmon-ph-icon" title="' + esc((node.props || {}).name || '') + '"></span>';
    }
    const component = components[type];
    if (component) return render(component(node.props || {}), selectValue);
    const props = node.props || {};
    if (type === 'style') return '<style>' + String(props.children || '') + '</style>';
    const attrText = attrString(props, selectValue);
    if (type === 'input') return '<input' + attrText + '>';
    let childValue = selectValue;
    if (type === 'select' && props.value !== undefined) childValue = props.value;
    const children = props.children === undefined ? '' : render(props.children, childValue);
    return '<' + type + attrText + '>' + children + '</' + type + '>';
  }

  const body = render(test.ContextMonitorPage());
  const html = '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '<title>Context Monitor snapshot</title>\n<style>\n'
    + ':root {\n'
    + '  --ui-text-primary: #17171c; --ui-text-secondary: #4c4c57; --ui-text-tertiary: #7c7c88;\n'
    + '  --ui-bg-card: #ffffff; --ui-bg-tertiary: #f0f0f3; --ui-bg-elevated: #ffffff;\n'
    + '  --ui-accent: #0053fd; --dt-border: #d9d9e0; --chrome-action-hover: #ececf1;\n'
    + '  --ui-green: #1f8a65; --ui-red: #cf2d56; --ui-status-warning: #b45309;\n'
    + '  --ui-blue: #0053fd; --ui-purple: #7a6fc4; --ui-orange: #c05f38; --ui-cyan: #3f6d79;\n'
    + '  --page-bg: #fafafa;\n}\n'
    + 'body.dark {\n'
    + '  --ui-text-primary: #e8e8ee; --ui-text-secondary: #b2b2bc; --ui-text-tertiary: #83838e;\n'
    + '  --ui-bg-card: #1d1f26; --ui-bg-tertiary: #262831; --ui-bg-elevated: #22242c;\n'
    + '  --ui-accent: #5b8cff; --dt-border: #343741; --chrome-action-hover: #2a2d36;\n'
    + '  --ui-green: #55a583; --ui-red: #e75e78; --ui-status-warning: #fbbf24;\n'
    + '  --ui-blue: #5b8cff; --ui-purple: #b0a6e4; --ui-orange: #e08a63; --ui-cyan: #6f9ba6;\n'
    + '  --page-bg: #101216;\n}\n'
    + 'body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', system-ui, sans-serif; background: var(--page-bg); }\n'
    + '*, *::before, *::after { box-sizing: border-box; }\n'
    + '#root { height: 100vh; overflow: hidden; }\n'
    + '.ctxmon-ph-icon { display: inline-block; width: 14px; height: 14px; border-radius: 4px; border: 1px solid var(--dt-border); vertical-align: -2px; }\n'
    + '.theme-toggle { position: fixed; top: 6px; right: 6px; z-index: 99; font-size: 11px; padding: 3px 8px; border: 1px solid var(--dt-border); border-radius: 6px; background: var(--ui-bg-card); color: var(--ui-text-secondary); cursor: pointer; }\n'
    + '</style>\n</head>\n<body class="dark">\n<div id="root">' + body + '</div>\n'
    + '<button class="theme-toggle" onclick="document.body.classList.toggle(\'dark\')">light / dark</button>\n'
    + '</body>\n</html>\n';
  writeFileSync(OUT, html);
  console.log('wrote ' + OUT + ' (' + html.length + ' bytes)');
}

copyFileSync(SRC, COPY);
main().then(function () {
  unlinkSync(COPY);
}).catch(function (error) {
  try { unlinkSync(COPY); } catch (ignored) {}
  console.error(error);
  process.exit(1);
});