// Desktop UI harness for hermes-context-monitor.
//
// Runs desktop/plugin.js (copied here by tests/test_desktop_js.py) against
// stub @hermes/plugin-sdk and react packages in tests/js/node_modules.
// Checks: registration shape, palette navigation, pure logic, session
// mapping, title mapping, the inline attempt facts, shallow page renders,
// the panels, the live strip, status chip, and the socket accelerator.
//
// Usage: node tests/js/run.mjs   (exit 0 and a final "OK <n>" on success)

import assert from 'assert';

import plugin, { __test } from './plugin.js';
import { host, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA, STATUSBAR_AREAS } from '@hermes/plugin-sdk';

const ROUTE = '/context-monitor';
const SID = '20261209_023803_4a0d97';
const CHILD_SID = 'bg_deadbeefcafe';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('PASS ' + name);
}

// -- fake ctx -----------------------------------------------------------------

const contributions = [];
const storeData = {};
const sockets = [];
const fakeCtx = {
  register: (contribution) => contributions.push(contribution),
  storage: {
    get: (key) => storeData[key],
    set: (key, value) => { storeData[key] = value; },
  },
  socket: (path, onMessage) => {
    sockets.push({ path, onMessage });
    return () => {};
  },
  rest: async (path) => ({ stub: true, path }),
};

plugin.register(fakeCtx);

// -- registration -------------------------------------------------------------

check('module shape', () => {
  assert.strictEqual(plugin.id, 'hermes-context-monitor');
  assert.strictEqual(plugin.name, 'Context Monitor');
  assert.strictEqual(typeof plugin.register, 'function');
  assert.strictEqual(typeof __test, 'object');
});

check('four contributions with correct areas', () => {
  assert.strictEqual(contributions.length, 4);
  const byId = {};
  for (const contribution of contributions) byId[contribution.id] = contribution;
  assert(byId.page, 'page missing');
  assert(byId.nav, 'nav missing');
  assert(byId.open, 'palette missing');
  assert(byId.statusbar, 'statusbar missing');

  assert.strictEqual(byId.page.area, ROUTES_AREA);
  assert.strictEqual(byId.page.data.path, ROUTE);
  assert.strictEqual(typeof byId.page.render, 'function');

  assert.strictEqual(byId.nav.area, SIDEBAR_NAV_AREA);
  assert.strictEqual(byId.nav.data.path, ROUTE);
  assert.strictEqual(byId.nav.data.label, 'Context Monitor');
  assert.strictEqual(byId.nav.data.codicon, 'eye');

  assert.strictEqual(byId.open.area, PALETTE_AREA);
  assert.strictEqual(byId.open.data.label, 'Open Context Monitor');
  assert.strictEqual(typeof byId.open.data.run, 'function');
  assert(Array.isArray(byId.open.data.keywords));

  assert.strictEqual(byId.statusbar.area, STATUSBAR_AREAS.right);
  assert.strictEqual(typeof byId.statusbar.render, 'function');
});

check('palette run navigates to the page', () => {
  globalThis.__CTXMON_NAVIGATIONS = [];
  const byId = {};
  for (const contribution of contributions) byId[contribution.id] = contribution;
  byId.open.data.run();
  assert.deepStrictEqual(globalThis.__CTXMON_NAVIGATIONS, [ROUTE]);
});

// -- pure logic ---------------------------------------------------------------

check('number and text helpers', () => {
  const t = __test;
  assert.strictEqual(t.compact(999), '999');
  assert.strictEqual(t.compact(1234), '1.2k');
  assert.strictEqual(t.compact(1500000), '1.5M');
  assert.strictEqual(t.compact(2000000000), '2B');
  assert.strictEqual(t.compact('x'), '0');
  assert.strictEqual(t.estTokens(100), 25);
  assert.strictEqual(t.estTokens(0), 0);
  assert.strictEqual(t.estTokens(null), 0);
  assert.strictEqual(t.fmtDuration(250), '250ms');
  assert.strictEqual(t.fmtDuration(1500), '1.5s');
  assert.strictEqual(t.qs({ a: 'x y', b: null, c: '', d: 3 }), '?a=x%20y&d=3');
  assert.strictEqual(t.qs({}), '');
  assert.strictEqual(t.messageChars({ content: 'hello' }), 5);
  assert.strictEqual(t.messageChars({ content: [{ t: 1 }] }), 9);
  assert.strictEqual(t.messageChars(null), 0);
});

check('session id shapes', () => {
  const t = __test;
  assert.strictEqual(t.sessionIdShape('cron_20261209'), 'cron');
  assert.strictEqual(t.sessionIdShape('bg_abc'), 'background');
  assert.strictEqual(t.sessionIdShape('room_abc'), 'room');
  assert.strictEqual(t.sessionIdShape('api_abc'), 'api');
  assert.strictEqual(t.sessionIdShape('run_abc'), 'run');
  assert.strictEqual(t.sessionIdShape(SID), 'chat');
  assert.strictEqual(t.sessionIdShape('weird-id'), 'unknown');
  assert.strictEqual(t.sessionIdShape(null), 'unknown');
});

check('resolveSession match order', () => {
  const t = __test;
  const sessionsData = {
    sessions: [
      { session_id: SID, request_count: 3, last_activity: 10.0 },
      { session_id: CHILD_SID, request_count: 1, last_activity: 9.0 },
    ],
    links: [{ parent_session_id: SID, child_session_id: CHILD_SID }],
  };
  // 1. exact runtime id
  assert.strictEqual(t.resolveSession(sessionsData, SID, null).session_id, SID);
  // 2. exact stored id
  assert.strictEqual(t.resolveSession(sessionsData, null, CHILD_SID).session_id, CHILD_SID);
  // 3. suffix on the last segment
  assert.strictEqual(t.resolveSession(sessionsData, 'runtime_4a0d97', null).session_id, SID);
  // 4. no match
  assert.strictEqual(t.resolveSession(sessionsData, 'nope', null), null);
  assert.strictEqual(t.resolveSession({ sessions: [] }, SID, SID), null);
  assert.strictEqual(t.resolveSession(null, SID, SID), null);
});

check('attempt rows carry the facts inline', () => {
  const t = __test;
  const tree = t.AttemptsPanel({
    onSelect: () => {},
    selectedId: 'r2',
    session: { request_count: 2, session_id: SID, last_activity: 10.0 },
    titles: {},
    turns: [
      { api_request_id: 'r1', api_call_count: 1, status: 'ok', started_at: 10.0, model: 'm', tool_count: 3, message_count: 12, duration_ms: 1500, request_char_count: 22300, approx_input_tokens: 5600 },
      { api_request_id: 'r2', api_call_count: 2, status: 'ok', started_at: 11.0, model: 'm', duration_ms: 800 },
    ],
  });
  const text = JSON.stringify(tree);
  assert(text.indexOf('#2') >= 0, 'call number missing');
  assert(text.indexOf('sent to the model') >= 0, 'row label missing');
  assert(text.indexOf('3 tools') >= 0, 'tool count missing');
  assert(text.indexOf('12 messages') >= 0, 'message count missing');
  assert(text.indexOf('~22.3k chars prompt (~5.6k tok est.)') >= 0, 'prompt size missing');
  assert(text.indexOf('host ~5.6k tok') >= 0, 'host estimate missing');
  assert(text.indexOf('1.5s') >= 0, 'duration missing');
  assert(text.indexOf('2 attempts') >= 0, 'attempt count missing');
  assert(text.indexOf('ctxmon-rowlist') >= 0, 'row list must scroll inside the panel');
  assert(text.indexOf('Requests sent to the model') >= 0, 'panel title missing');
});

check('attempt facts answer what is sent', () => {
  const t = __test;
  const facts = t.attemptFacts({
    tool_count: 2, message_count: 1, request_char_count: 400,
    approx_input_tokens: 4321, model: 'test-model',
  });
  assert.deepStrictEqual(facts, [
    'sent to the model', '2 tools', '1 message',
    '~400 chars prompt (~100 tok est.)', 'host ~4.3k tok', 'test-model',
  ]);
  const singular = t.attemptFacts({ tool_count: 1, message_count: 1 });
  assert(singular.indexOf('1 tool') >= 0, 'singular tool label missing');
  assert(singular.indexOf('1 message') >= 0, 'singular message label missing');
  assert.deepStrictEqual(t.attemptFacts({}), ['sent to the model']);
});

check('tool field extraction, flat and nested', () => {
  const t = __test;
  assert.strictEqual(t.toolName({ name: 'flat', description: 'd' }), 'flat');
  assert.strictEqual(t.toolName({ function: { name: 'nested' } }), 'nested');
  assert.strictEqual(t.toolName(null), '');
  assert.strictEqual(t.toolDescription({ function: { description: 'z' } }), 'z');
  const params = { properties: { x: {} } };
  assert.deepStrictEqual(t.toolParameters({ parameters: params }), params);
  assert.deepStrictEqual(t.toolParameters({ input_schema: params }), params);
  assert.deepStrictEqual(t.toolParameters({ function: { parameters: params } }), params);
  assert.strictEqual(t.toolParameters({}), null);
});

check('usagePercent fallback', () => {
  const t = __test;
  assert.strictEqual(t.usagePercent({ context_percent: 42 }), 42);
  assert.strictEqual(t.usagePercent({ context_used: 50, context_max: 200 }), 25);
  assert.strictEqual(t.usagePercent({ context_used: 50, context_max: 0 }), null);
  assert.strictEqual(t.usagePercent(null), null);
});

check('title mapping from persisted sessions', () => {
  const t = __test;
  const map = t.titleMap({ sessions: [{ id: SID, title: 'My conversation' }, { id: CHILD_SID }, { title: 'no id' }] });
  assert.deepStrictEqual(map, { [SID]: 'My conversation' });
  assert.strictEqual(t.titleFor(map, SID), 'My conversation');
  // Suffix match on the last id segment.
  assert.strictEqual(t.titleFor(map, 'runtime_4a0d97'), 'My conversation');
  assert.strictEqual(t.titleFor(map, 'nope'), null);
  assert.strictEqual(t.titleFor(null, SID), null);
  assert.strictEqual(t.titleFor(map, null), null);
  assert.deepStrictEqual(t.titleMap(null), {});
  assert.deepStrictEqual(t.titleMap({ sessions: [] }), {});
  const children = t.childMap({ links: [{ parent_session_id: SID, child_session_id: CHILD_SID }] });
  assert.deepStrictEqual(children, { [CHILD_SID]: SID });
  assert.deepStrictEqual(t.childMap(null), {});
});

check('session label prefers the title', () => {
  const t = __test;
  const titles = { [SID]: 'My conversation' };
  assert.strictEqual(t.sessionLabel(titles, [SID]), 'My conversation');
  assert.strictEqual(t.sessionLabel(titles, ['runtime_nope', SID]), 'My conversation');
  assert.strictEqual(t.sessionLabel({}, ['20261209_023803_4a0d97']), '4a0d97');
  assert.strictEqual(t.sessionLabel({}, [null, null]), null);
});

// -- shallow page renders ------------------------------------------------------

const sessionsData = {
  sessions: [
    { session_id: SID, request_count: 2, last_activity: 10.0 },
    { session_id: CHILD_SID, request_count: 1, last_activity: 9.0 },
  ],
  links: [{ parent_session_id: SID, child_session_id: CHILD_SID }],
};

check('page renders the single page for the last active session', () => {
  host.state.focusedSessionId.set(SID);
  host.state.focusedSessionProfile.set('default');
  globalThis.__CTXMON_QUERIES = {
    'hermes-context-monitor:health': {
      data: { capture_enabled: true, redact_enabled: true, version: '0.1.0', store: { requests: 2, payload_bytes: 100 } },
      error: null,
    },
    'hermes-context-monitor:sessions': { data: sessionsData, error: null },
    'hermes-context-monitor:titles:default': {
      data: { sessions: [{ id: SID, title: 'My conversation' }] },
      error: null,
    },
    ['hermes-context-monitor:turns:' + SID]: {
      data: { session_id: SID, turns: [
        { api_request_id: 'r1', turn_id: 't1', api_call_count: 1, retry_count: 0, status: 'ok', started_at: 10.0, model: 'test-model', tool_count: 1, message_count: 2, request_char_count: 400, approx_input_tokens: 100 },
      ] },
      error: null,
    },
    'hermes-context-monitor:request:r1': {
      data: {
        tools: [{ name: 'terminal' }],
        messages: [{ role: 'user', content: 'hi' }],
        system_prompt: 'x'.repeat(100),
        approx_input_tokens: 4321,
        model: 'test-model',
        started_at: 10.0,
        status: 'ok',
        sections: [{ label: 'identity', start: 0, end: 50, text: 'x' }],
      },
      error: null,
    },
    ['hermes-context-monitor:breakdown:' + SID]: {
      data: {
        categories: [{ id: 'sys', label: 'System prompt', tokens: 1200 }],
        context_used: 4000,
        context_max: 20000,
        context_percent: 20,
        model: 'test-model',
      },
      error: null,
    },
    ['hermes-context-monitor:compactions:' + SID]: {
      data: { session_id: SID, compactions: [
        { id: 1, at: 10.0, kind: 'proactive', reason: 'token_threshold', before_tokens: 90000, after_tokens: 30000, messages_removed: 12 },
      ] },
      error: null,
    },
  };
  const tree = __test.ContextMonitorPage();
  const text = JSON.stringify(tree);
  assert(text.indexOf('Context Monitor') >= 0, 'header missing');
  assert(text.indexOf('My conversation') >= 0, 'session title missing');
  assert(text.indexOf(SID) >= 0, 'session id missing as secondary label');
  // The detail record reaches the panels as props. Panel titles render
  // inside the panel components, checked in the panels test below.
  assert(text.indexOf('terminal') >= 0, 'detail record missing from panels');
  assert(text.indexOf('"AttemptsPanel"') >= 0, 'attempts panel missing');
  assert(text.indexOf('"CompactionsPanel"') >= 0, 'compactions panel missing');
  assert(text.indexOf('token_threshold') >= 0, 'compaction reason missing');
  assert(text.indexOf('ctxmon-grid') >= 0, 'grid layout missing');
  assert(text.indexOf('ctxmon-footer') >= 0, 'footer missing');
  assert(text.indexOf('"details"') < 0, 'nested dropdowns must be gone');
  assert(text.indexOf('SegmentedControl') < 0, 'tab control must be gone');
});

check('page ships its own theme-aware stylesheet', () => {
  const css = __test.PLUGIN_CSS;
  assert(css.indexOf('.ctxmon {') >= 0, 'root rule missing');
  assert(css.indexOf('color-scheme: light') >= 0, 'light scheme missing');
  assert(css.indexOf('color-scheme: dark') >= 0, 'dark scheme missing');
  assert(css.indexOf('grid-template-areas') >= 0, 'grid layout missing');
  assert(css.indexOf('overflow-y: auto') >= 0, 'panel scroll missing');
  assert(css.indexOf('var(--dt-border)') >= 0, 'theme border missing');
  assert(css.indexOf('var(--chrome-action-hover)') >= 0, 'hover token missing');
  assert(css.indexOf('var(--ui-text-primary)') >= 0, 'theme text missing');
});

check('panels render titles and counts, no nested dropdowns', () => {
  const t = __test;
  const detail = {
    sections: [{ label: 'identity', start: 0, end: 100, text: 'x' }],
    tools: [{ name: 'terminal', description: 'd', parameters: { properties: { a: {} } } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  const sections = JSON.stringify(t.SectionsPanel({ detail: detail }));
  assert(sections.indexOf('System prompt sections') >= 0, 'sections title missing');
  assert(sections.indexOf('1 sections') >= 0, 'sections count missing');
  const tools = JSON.stringify(t.ToolsPanel({ detail: detail }));
  assert(tools.indexOf('Tools sent') >= 0, 'tools title missing');
  assert(tools.indexOf('terminal') >= 0, 'tool name missing');
  const messages = JSON.stringify(t.MessagesPanel({ detail: detail }));
  assert(messages.indexOf('Messages') >= 0, 'messages title missing');
  const raw = JSON.stringify(t.RawPanel({ detail: detail }));
  assert(raw.indexOf('Raw capture') >= 0, 'raw title missing');
  assert(sections.indexOf('"details"') < 0, 'panels must not be dropdowns');
});

check('compactions panel lists events', () => {
  const t = __test;
  const empty = JSON.stringify(t.CompactionsPanel({ compactionsQ: { data: { compactions: [] } } }));
  assert(empty.indexOf('No compactions recorded') >= 0, 'empty caption missing');
  const tree = t.CompactionsPanel({
    compactionsQ: { data: { compactions: [
      { id: 1, at: 10.0, kind: 'proactive', reason: 'token_threshold', before_tokens: 90000, after_tokens: 30000, messages_removed: 12 },
    ] } },
  });
  const text = JSON.stringify(tree);
  assert(text.indexOf('Compactions') >= 0, 'title missing');
  assert(text.indexOf('proactive') >= 0, 'kind missing');
  assert(text.indexOf('token_threshold') >= 0, 'reason missing');
  assert(text.indexOf('90k') >= 0, 'before tokens missing');
  assert(text.indexOf('30k') >= 0, 'after tokens missing');
  assert(text.indexOf('12 msgs removed') >= 0, 'removed count missing');
});

check('page defaults to the last active session when focus does not match', () => {
  host.state.focusedSessionId.set('nomatch_session');
  globalThis.__CTXMON_QUERIES = {
    'hermes-context-monitor:health': {
      data: { capture_enabled: true, store: { requests: 3, payload_bytes: 10 } },
      error: null,
    },
    'hermes-context-monitor:sessions': { data: sessionsData, error: null },
    ['hermes-context-monitor:turns:' + SID]: {
      data: { session_id: SID, turns: [
        { api_request_id: 'r1', turn_id: 't1', api_call_count: 1, retry_count: 0, status: 'ok', started_at: 10.0, model: 'test-model', tool_count: 1, message_count: 2 },
      ] },
      error: null,
    },
    'hermes-context-monitor:request:r1': {
      data: {
        tools: [{ name: 'terminal' }],
        messages: [{ role: 'user', content: 'hi' }],
        system_prompt: 'x'.repeat(100),
        approx_input_tokens: 4321,
        model: 'test-model',
        started_at: 10.0,
        status: 'ok',
      },
      error: null,
    },
  };
  const tree = __test.ContextMonitorPage();
  const text = JSON.stringify(tree);
  // sessionsData lists SID first (last_activity DESC): it is the default pick.
  assert(text.indexOf(SID) >= 0, 'last active session missing');
  assert(text.indexOf('terminal') >= 0, 'default session detail missing');
  assert(text.indexOf('Captured sessions') < 0, 'old session browser must be gone');
});

check('page renders notices for a disabled backend', () => {
  host.state.focusedSessionId.set(null);
  globalThis.__CTXMON_QUERIES = {
    'hermes-context-monitor:health': { data: null, error: new Error('404 not found') },
    'hermes-context-monitor:sessions': { data: null, error: new Error('404 not found') },
  };
  const tree = __test.ContextMonitorPage();
  const text = JSON.stringify(tree);
  assert(text.indexOf('backend unavailable') >= 0, 'backend notice missing');
});

check('live strip degrades to one caption line', () => {
  const empty = __test.LiveStrip({ breakdown: undefined, usage: null, sessionLabel: null });
  assert(JSON.stringify(empty).indexOf('no live numbers yet') >= 0, 'empty caption missing');
  const full = __test.LiveStrip({
    breakdown: { categories: [{ id: 'sys', label: 'System prompt', tokens: 1200 }], context_used: 4000, context_max: 20000, context_percent: 20, model: 'm' },
    usage: null,
    sessionLabel: 'My conversation',
  });
  const fullText = JSON.stringify(full);
  assert(fullText.indexOf('Live context') >= 0, 'strip title missing');
  assert(fullText.indexOf('focused: My conversation') >= 0, 'session reference missing');
  assert(fullText.indexOf('4k') >= 0, 'used tokens missing');
  assert(fullText.indexOf('categories') < 0, 'categories dropdown must be gone');
});

// -- status chip ---------------------------------------------------------------

check('status chip shows context percent', () => {
  host.state.focusedUsage.set({ context_percent: 42 });
  const chip = __test.StatusChip();
  assert(chip, 'chip should render');
  assert(JSON.stringify(chip).indexOf('42%') >= 0, 'percent missing');

  host.state.focusedUsage.set({ context_used: 50, context_max: 200 });
  const fallback = __test.StatusChip();
  assert(JSON.stringify(fallback).indexOf('25%') >= 0, 'fallback percent missing');

  host.state.focusedUsage.set(null);
  assert.strictEqual(__test.StatusChip(), null, 'chip hides without usage');
});

// -- socket accelerator ----------------------------------------------------------

check('socket registers /events and invalidates on capture', () => {
  assert(sockets.length >= 1, 'no socket registered');
  const socket = sockets[sockets.length - 1];
  assert.strictEqual(socket.path, '/events');
  const before = (globalThis.__CTXMON_INVALIDATIONS || []).length;
  socket.onMessage({ type: 'capture' });
  const after = (globalThis.__CTXMON_INVALIDATIONS || []).length;
  assert(after > before, 'capture event did not invalidate');
  const atNull = (globalThis.__CTXMON_INVALIDATIONS || []).length;
  socket.onMessage(null);
  assert.strictEqual((globalThis.__CTXMON_INVALIDATIONS || []).length, atNull, 'null frame must not invalidate');
});

console.log('OK ' + passed);