// Desktop UI harness for hermes-context-monitor.
//
// Runs desktop/plugin.js (copied here by tests/test_desktop_js.py) against
// stub @hermes/plugin-sdk and react packages in tests/js/node_modules.
// Checks: registration shape, palette navigation, pure logic, session
// mapping, title mapping, the grouped session picker, chronological
// numbering, the inline attempt facts,
// the aux chip, the usage bar helpers and render, the ordered sequence bar,
// the window scaling math and its displayed==focused gate, the segment hover
// controller and segment bar, the delta chip and sparkline helpers, the
// compaction diff helper and link row, the two-stage compaction summary
// extraction, shallow page renders, the panel header bar slot, the shared
// header bar palette with its adjacent-distinctness and contrast
// measurements, the row ribbons, the title-free request rows, the panels,
// the raw copy button, the summary band, status chip, and the socket
// accelerator.
//
// Usage: node tests/js/run.mjs   (exit 0 and a final "OK <n>" on success)

import assert from 'assert';

import { jsx } from 'react/jsx-runtime';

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

check('attempt rows number chronologically, not by api_call_count', () => {
  const t = __test;
  const tree = t.AttemptsPanel({
    onSelect: () => {},
    selectedId: 'r2',
    session: { request_count: 2, session_id: SID, last_activity: 10.0 },
    titles: {},
    turns: [
      { api_request_id: 'r1', api_call_count: 52, status: 'ok', started_at: 10.0, model: 'm', tool_count: 3, message_count: 12, duration_ms: 1500, request_char_count: 22300, approx_input_tokens: 5600 },
      { api_request_id: 'r2', api_call_count: 53, status: 'ok', started_at: 11.0, model: 'm', duration_ms: 800, approx_input_tokens: 8000 },
    ],
  });
  const text = JSON.stringify(tree);
  assert(text.indexOf('#1') >= 0, 'chronological number missing');
  assert(text.indexOf('#2') >= 0, 'chronological number missing');
  assert(text.indexOf('#52') < 0, 'api_call_count must not render');
  assert(text.indexOf('#53') < 0, 'api_call_count must not render');
  assert(text.indexOf('ctxmon-dot-ok') >= 0, 'status dot missing');
  assert(text.indexOf('+2.4k') >= 0, 'delta chip missing');
  assert(text.indexOf('3 tools') >= 0, 'tool count missing');
  assert(text.indexOf('12 messages') >= 0, 'message count missing');
  assert(text.indexOf('~22.3k chars prompt (~5.6k tok est.)') >= 0, 'prompt size missing');
  assert(text.indexOf('host ~5.6k tok') >= 0, 'host estimate missing');
  assert(text.indexOf('1.5s') >= 0, 'duration missing');
  assert(text.indexOf('2 attempts') >= 0, 'attempt count missing');
  assert(text.indexOf('ctxmon-rowlist') >= 0, 'row list must scroll inside the panel');
  assert(text.indexOf('Requests sent to the model') >= 0, 'panel title missing');
  assert(text.indexOf('"sent to the model"') < 0, 'row filler must be gone');
});

check('aux chip names the aux task and tints compression', () => {
  const t = __test;
  assert.strictEqual(t.auxChipClass('compression'), 'ctxmon-aux ctxmon-aux-compression');
  assert.strictEqual(t.auxChipClass('title_generation'), 'ctxmon-aux');
  const tree = t.AttemptsPanel({
    onSelect: () => {},
    selectedId: null,
    session: { session_id: SID },
    titles: {},
    turns: [
      { api_request_id: 'r1', status: 'ok', started_at: 10.0, aux_task: 'compression' },
      { api_request_id: 'r2', status: 'ok', started_at: 11.0, aux_task: 'title_generation' },
      { api_request_id: 'r3', status: 'ok', started_at: 12.0 },
    ],
  });
  const text = JSON.stringify(tree);
  assert(text.indexOf('ctxmon-aux-compression') >= 0, 'compression chip class missing');
  assert(text.indexOf('compression') >= 0, 'aux task name missing');
  assert(text.indexOf('title_generation') >= 0, 'other aux task name missing');
});

check('attempt facts answer what is sent', () => {
  const t = __test;
  const facts = t.attemptFacts({
    tool_count: 2, message_count: 1, request_char_count: 400,
    approx_input_tokens: 4321, model: 'test-model',
  });
  assert.deepStrictEqual(facts, [
    '2 tools', '1 message',
    '~400 chars prompt (~100 tok est.)', 'host ~4.3k tok', 'test-model',
  ]);
  const singular = t.attemptFacts({ tool_count: 1, message_count: 1 });
  assert(singular.indexOf('1 tool') >= 0, 'singular tool label missing');
  assert(singular.indexOf('1 message') >= 0, 'singular message label missing');
  assert.deepStrictEqual(t.attemptFacts({}), []);
});

check('usage bar helper builds the frozen segments', () => {
  const t = __test;
  assert.strictEqual(t.usageSegments(null), null, 'null breakdown draws no bar');
  assert.strictEqual(t.usageSegments({}), null, 'empty breakdown draws no bar');
  const breakdown = {
    system_chars: 20000, memory_chars: 4000, prompt_other_chars: 16000,
    tools_chars: 4000, user_chars: 2000, assistant_chars: 4000,
    tool_chars: 8000, other_chars: 0,
  };
  const segments = t.usageSegments(breakdown);
  assert(Array.isArray(segments), 'segments must be an array');
  assert.strictEqual(segments.length, 6, 'six frozen segments');
  assert.strictEqual(segments[0].label, 'prompt');
  assert.strictEqual(segments[1].label, 'tools');
  assert.strictEqual(segments[2].label, 'user');
  assert.strictEqual(segments[3].label, 'assistant');
  assert.strictEqual(segments[4].label, 'tool results');
  assert.strictEqual(segments[5].label, 'other');
  // The prompt segment carries the whole system prompt; memory folds in.
  assert.strictEqual(segments[0].tokens, 5000);
  assert.strictEqual(segments[0].color, 'var(--ui-cyan, #4c7f8c)');
  let total = 0;
  let pctSum = 0;
  for (let i = 0; i < segments.length; i++) {
    total += segments[i].tokens;
    pctSum += segments[i].percent;
  }
  assert.strictEqual(total, 9500, 'token total');
  assert(Math.abs(pctSum - 100) < 0.01, 'percents must sum to 100');
  assert.strictEqual(t.TOOLTIP_DELAY_MS, 1000, 'tooltip delay constant');
});

check('usage bar draws nothing without a breakdown', () => {
  const t = __test;
  assert.strictEqual(t.UsageBar({ breakdown: null, usage: null }), null, 'null breakdown draws no bar');
  assert.strictEqual(t.UsageBar({ breakdown: {}, usage: null }), null, 'empty breakdown draws no bar');
  const bar = t.UsageBar({ breakdown: { system_chars: 8000 }, usage: null });
  assert(bar !== null, 'bar must render with a breakdown');
  assert.strictEqual(bar.type, 'SegmentBar', 'usage bar renders the shared segment bar');
  assert.strictEqual(bar.props.className, 'ctxmon-usagebar', 'usage bar class missing');
  assert.strictEqual(bar.props.segments.length, 6, 'six segments');
  assert.strictEqual(bar.props.title, undefined, 'whole-bar title must be gone');
});

check('ordered request bar renders one segment per message in order', () => {
  const t = __test;
  // The frozen backend schema: sequence is an ordered array of
  // { role, chars }, one entry per message in stored order.
  const breakdown = {
    system_chars: 20000, memory_chars: 4000, prompt_other_chars: 16000,
    tools_chars: 4000, user_chars: 2000, assistant_chars: 4000,
    tool_chars: 8000, other_chars: 0,
    sequence: [
      { role: 'system', chars: 20000 },
      { role: 'user', chars: 800 },
      { role: 'assistant', chars: 1200 },
      { role: 'tool', chars: 3000 },
      { role: 'tool', chars: 5000 },
      { role: 'assistant', chars: 2800 },
      { role: 'user', chars: 1200 },
    ],
  };
  const segments = t.sequenceSegments(breakdown);
  assert(Array.isArray(segments), 'segments must be an array');
  assert.strictEqual(segments.length, 7, 'one segment per message');
  // Role colors reuse the existing role chip colors.
  assert.strictEqual(segments[0].color, 'var(--ui-cyan, #4c7f8c)', 'system segment is cyan');
  assert.strictEqual(segments[1].color, 'var(--ui-blue, #0053fd)', 'user segment is blue');
  assert.strictEqual(segments[2].color, 'var(--ui-purple, #9e94d5)', 'assistant segment is purple');
  assert.strictEqual(segments[3].color, 'var(--ui-orange, #db704b)', 'tool segment is orange');
  assert.strictEqual(segments[4].color, 'var(--ui-orange, #db704b)', 'second tool segment is orange');
  assert.strictEqual(segments[5].color, 'var(--ui-purple, #9e94d5)', 'assistant segment is purple');
  assert.strictEqual(segments[6].color, 'var(--ui-blue, #0053fd)', 'user segment is blue');
  // Segment size is the message relative size: estTokens = round(chars / 4).
  assert.strictEqual(segments[0].tokens, 5000, 'estTokens of 20000 chars');
  assert.strictEqual(segments[1].tokens, 200, 'estTokens of 800 chars');
  assert.strictEqual(segments[3].tokens, 750, 'estTokens of 3000 chars');
  assert.strictEqual(segments[4].tokens, 1250, 'estTokens of 5000 chars');
  // Stored order is preserved: the key carries the sequence index.
  assert.strictEqual(segments[0].key, 'system:0');
  assert.strictEqual(segments[4].key, 'tool:4');
  // Unknown roles take the tertiary neutral.
  const odd = t.sequenceSegments({ sequence: [{ role: 'weird', chars: 400 }, { role: 'user', chars: 400 }] });
  assert.strictEqual(odd[0].color, 'var(--ui-text-tertiary, #7c7c88)', 'unknown role is neutral');
  assert.strictEqual(odd[1].color, 'var(--ui-blue, #0053fd)', 'known role keeps its color');
  // Self-relative percents tile 100.
  let pctSum = 0;
  for (let i = 0; i < segments.length; i++) pctSum += segments[i].percent;
  assert(Math.abs(pctSum - 100) < 1e-9, 'percents must sum to 100');
  // Tool schemas are not segments: seven messages draw seven segments even
  // though the breakdown carries tools_chars.
  assert.strictEqual(segments.length, breakdown.sequence.length, 'no tools segment is added');
});

check('ordered bar falls back to the aggregated bar on old rows', () => {
  const t = __test;
  assert.strictEqual(t.sequenceSegments(null), null, 'null breakdown has no sequence');
  assert.strictEqual(t.sequenceSegments({}), null, 'empty breakdown has no sequence');
  assert.strictEqual(t.sequenceSegments({ sequence: null }), null, 'null sequence falls back');
  assert.strictEqual(t.sequenceSegments({ sequence: [] }), null, 'empty sequence falls back');
  assert.strictEqual(t.sequenceSegments({ sequence: [{ role: 'user', chars: 0 }] }), null, 'zero tokens falls back');
  // Malformed entries are skipped and never crash the bar.
  const odd = t.sequenceSegments({ sequence: [null, { role: 'user', chars: 400 }, 42, { chars: 800 }] });
  assert.strictEqual(odd.length, 2, 'malformed entries are skipped');
  assert.strictEqual(odd[0].color, 'var(--ui-blue, #0053fd)', 'the valid entry keeps its role color');
  assert.strictEqual(odd[1].color, 'var(--ui-text-tertiary, #7c7c88)', 'a missing role is neutral');
  // Old rows keep rendering the aggregated bar.
  const oldRow = t.UsageBar({ breakdown: { system_chars: 8000 } });
  assert(oldRow !== null, 'old row still draws the aggregated bar');
  assert.strictEqual(oldRow.props.segments.length, 6, 'aggregated bar keeps six segments');
  assert.strictEqual(oldRow.props.segments[0].label, 'prompt', 'aggregated order stays frozen');
  // New rows draw one segment per message.
  const newRow = t.UsageBar({
    breakdown: { sequence: [{ role: 'user', chars: 400 }, { role: 'assistant', chars: 800 }] },
  });
  assert.strictEqual(newRow.props.segments.length, 2, 'new row draws one segment per message');
  assert.strictEqual(newRow.props.segments[0].label.indexOf('user'), 0, 'segment label names the role');
});

check('window scaling: widths are window shares, clamped at 100', () => {
  const t = __test;
  const segments = [
    { key: 'a', label: 'a', chars: 400, tokens: 100, color: '#111111', percent: 12.5 },
    { key: 'b', label: 'b', chars: 800, tokens: 200, color: '#222222', percent: 25 },
    { key: 'c', label: 'c', chars: 2800, tokens: 700, color: '#333333', percent: 62.5 },
  ];
  // The track represents the window: each width is estTokens / context_max.
  const scaled = t.windowSegments(segments, 1000);
  assert.strictEqual(scaled[0].percent, 10, '100 tokens of a 1000-token window');
  assert.strictEqual(scaled[1].percent, 20, '200 tokens of a 1000-token window');
  assert.strictEqual(scaled[2].percent, 70, '700 tokens of a 1000-token window');
  // The unfilled remainder of the track is the free context: a 1000-token
  // message set in a 2000-token window fills half the track.
  const half = t.windowSegments(segments, 2000);
  let halfSum = 0;
  for (let i = 0; i < half.length; i++) halfSum += half[i].percent;
  assert(Math.abs(halfSum - 50) < 1e-9, 'the free context fills the unfilled track');
  assert(halfSum <= 100 + 1e-9, 'fill must not exceed the window');
  // Overflow clamps the fill at 100 by scaling every segment down.
  const over = t.windowSegments(segments, 500);
  assert.strictEqual(over[0].percent, 10, 'clamp scales the first segment');
  assert.strictEqual(over[1].percent, 20, 'clamp scales the second segment');
  assert.strictEqual(over[2].percent, 70, 'clamp scales the third segment');
  let overSum = 0;
  for (let i = 0; i < over.length; i++) overSum += over[i].percent;
  assert(Math.abs(overSum - 100) < 1e-9, 'overflow clamps the fill to exactly 100');
  // Unknown or zero window keeps the bar self-relative.
  assert.strictEqual(t.windowSegments(segments, 0), segments, 'zero window keeps self-relative');
  assert.strictEqual(t.windowSegments(segments, null), segments, 'null window keeps self-relative');
  assert.strictEqual(t.windowSegments(segments, undefined), segments, 'missing window keeps self-relative');
});

check('usage bar scales against the window only when contextMax is known', () => {
  const t = __test;
  const breakdown = {
    sequence: [
      { role: 'system', chars: 40000 },
      { role: 'user', chars: 4000 },
    ],
  };
  // With a window, widths are shares of the window: 10000 and 1000 tokens
  // of a 200000-token window.
  const scaled = t.UsageBar({ breakdown: breakdown, contextMax: 200000 });
  assert.strictEqual(scaled.props.segments.length, 2, 'one segment per message');
  assert.strictEqual(scaled.props.segments[0].percent, 5, '10000 / 200000 of the window');
  assert.strictEqual(scaled.props.segments[1].percent, 0.5, '1000 / 200000 of the window');
  // Without a window, widths stay self-relative shares of the messages.
  const plain = t.UsageBar({ breakdown: breakdown });
  assert(Math.abs(plain.props.segments[0].percent - (10000 / 11000) * 100) < 1e-9, 'self-relative first share');
  assert(Math.abs(plain.props.segments[1].percent - (1000 / 11000) * 100) < 1e-9, 'self-relative second share');
  // The aggregated fallback path ignores the window: old rows stay
  // self-relative.
  const oldRow = t.UsageBar({ breakdown: { system_chars: 40000 }, contextMax: 200000 });
  assert.strictEqual(oldRow.props.segments.length, 6, 'old rows keep the aggregated bar');
  assert.strictEqual(oldRow.props.segments[0].percent, 100, 'aggregated bar stays self-relative');
});

check('segment hover controller delays the tooltip by exactly 1000 ms', () => {
  const t = __test;
  const states = [];
  let pending = null;
  const timers = {
    set: (fn, ms) => { pending = { fn, ms }; return 7; },
    clear: () => { pending = null; },
  };
  const controller = t.createHoverController((state) => states.push(state), t.TOOLTIP_DELAY_MS, timers);
  controller.enter('prompt');
  assert(pending !== null, 'hover must start a timer');
  assert.strictEqual(pending.ms, 1000, 'tooltip delay is exactly 1000 ms');
  assert.strictEqual(states[states.length - 1].hoverKey, 'prompt', 'hover outlines the entered segment');
  assert.strictEqual(states[states.length - 1].tipKey, null, 'no tooltip before the delay');
  pending.fn();
  pending = null;
  assert.strictEqual(states[states.length - 1].tipKey, 'prompt', 'tooltip names the segment after the delay');
  controller.leave();
  assert.strictEqual(states[states.length - 1].hoverKey, null, 'leave clears the outline');
  assert.strictEqual(states[states.length - 1].tipKey, null, 'leave clears the tooltip');
  assert.strictEqual(pending, null, 'leave clears the pending timer');
  controller.enter('tools');
  controller.leave();
  assert.strictEqual(pending, null, 'leave inside the delay cancels the timer');
  assert.strictEqual(states[states.length - 1].tipKey, null, 'no tooltip when the pointer leaves within 1 s');
});

check('segment hover controller restarts the timer on re-enter', () => {
  const t = __test;
  const states = [];
  let pending = null;
  const timers = {
    set: (fn, ms) => { pending = { fn, ms }; return 7; },
    clear: () => { pending = null; },
  };
  const controller = t.createHoverController((state) => states.push(state), t.TOOLTIP_DELAY_MS, timers);
  controller.enter('a');
  controller.enter('b');
  assert.strictEqual(states[states.length - 1].hoverKey, 'b', 're-enter outlines the new segment');
  pending.fn();
  pending = null;
  assert.strictEqual(states[states.length - 1].tipKey, 'b', 'the restarted timer names the new segment');
});

check('segment bar wires hover on every segment', () => {
  const t = __test;
  const bar = t.SegmentBar({
    className: 'ctxmon-usagebar',
    segments: [
      { key: 'a', label: 'alpha', percent: 60, color: '#101010' },
      { key: 'b', label: 'beta', percent: 40, color: '#202020' },
    ],
  });
  assert.strictEqual(bar.type, 'span');
  assert.strictEqual(bar.props.className, 'ctxmon-usagebar');
  const track = bar.props.children[0];
  assert.strictEqual(track.type, 'span');
  assert.strictEqual(track.props.className, 'ctxmon-segtrack');
  assert.strictEqual(track.props.children.length, 2, 'one span per segment');
  for (let i = 0; i < 2; i++) {
    const seg = track.props.children[i];
    assert.strictEqual(typeof seg.props.onMouseEnter, 'function', 'segment must wire mouse enter');
    assert.strictEqual(typeof seg.props.onMouseLeave, 'function', 'segment must wire mouse leave');
    assert.strictEqual(seg.props.className, 'ctxmon-seg', 'no outline before hover');
  }
  assert.strictEqual(bar.props.children.length, 1, 'no tooltip before hover');
  assert.strictEqual(t.segmentClass('a', 'a'), 'ctxmon-seg ctxmon-seg-on');
  assert.strictEqual(t.segmentClass('a', null), 'ctxmon-seg');
  assert.strictEqual(t.segmentClass('a', 'b'), 'ctxmon-seg');
  assert.strictEqual(t.tipLeft(2), 8, 'tooltip anchor clamps at the left end');
  assert.strictEqual(t.tipLeft(98), 92, 'tooltip anchor clamps at the right end');
  assert.strictEqual(t.tipLeft(50), 50, 'tooltip anchor follows the segment center');
});

check('tools header bar hover names the tool and clears on leave', () => {
  const t = __test;
  const big = { name: 'big', description: 'x'.repeat(100) };
  const small = { name: 'small', description: 'y'.repeat(50) };
  const tree = t.ToolsPanel({ detail: { tools: [small, big] } });
  assert.strictEqual(tree.props.headerBar.type, 'SegmentBar', 'the tools bar renders the shared segment bar');
  const segments = tree.props.headerBar.props.segments;
  assert.strictEqual(segments.length, 2, 'one segment per tool');
  assert.strictEqual(segments[0].label, 'big', 'the tooltip label is the tool name');
  assert.strictEqual(segments[1].label, 'small', 'the tooltip label is the tool name');

  // Drive the real handlers of the rendered bar with fake global timers:
  // enter schedules the tooltip timer at exactly 1000 ms, leave cancels it.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let scheduled = null;
  globalThis.setTimeout = function (fn, ms) { scheduled = { fn: fn, ms: ms }; return 11; };
  globalThis.clearTimeout = function () { scheduled = null; };
  try {
    const bar = t.SegmentBar({ className: 'ctxmon-headerbar', segments: segments });
    const track = bar.props.children[0];
    assert.strictEqual(track.props.className, 'ctxmon-segtrack', 'header bar draws a segment track');
    assert.strictEqual(track.props.children.length, 2, 'one span per tool segment');
    assert.strictEqual(bar.props.children.length, 1, 'no tooltip before hover');
    for (let i = 0; i < 2; i++) {
      const seg = track.props.children[i];
      assert.strictEqual(typeof seg.props.onMouseEnter, 'function', 'segment must wire mouse enter');
      assert.strictEqual(typeof seg.props.onMouseLeave, 'function', 'segment must wire mouse leave');
      assert.strictEqual(seg.props.className, 'ctxmon-seg', 'no outline before hover');
    }
    const seg0 = track.props.children[0];
    seg0.props.onMouseEnter();
    assert(scheduled !== null, 'enter must start the tooltip timer');
    assert.strictEqual(scheduled.ms, 1000, 'the tooltip delay is exactly 1000 ms');
    seg0.props.onMouseLeave();
    assert.strictEqual(scheduled, null, 'leave must clear the pending timer');
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }

  // Drive the shared hover chain with the tools keys: after the delay the
  // tooltip names the tool, the hovered segment carries the outline class,
  // and leave clears the outline, the tooltip, and the pending timer.
  const states = [];
  let pending = null;
  const timers = {
    set: (fn, ms) => { pending = { fn: fn, ms: ms }; return 7; },
    clear: () => { pending = null; },
  };
  const controller = t.createHoverController((state) => states.push(state), t.TOOLTIP_DELAY_MS, timers);
  controller.enter(segments[0].key);
  assert.strictEqual(states[states.length - 1].hoverKey, 'big', 'enter outlines the tool segment');
  assert.strictEqual(states[states.length - 1].tipKey, null, 'no tooltip before the delay');
  pending.fn();
  pending = null;
  assert.strictEqual(states[states.length - 1].tipKey, 'big', 'the tooltip names the tool after the delay');
  let tipSeg = null;
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].key === states[states.length - 1].tipKey) tipSeg = segments[i];
  }
  assert(tipSeg !== null && tipSeg.label.length > 0, 'the tooltip label is the tool name, not empty');
  assert.strictEqual(t.segmentClass(segments[0].key, 'big'), 'ctxmon-seg ctxmon-seg-on', 'the hovered segment carries the outline class');
  assert.strictEqual(t.segmentClass(segments[1].key, 'big'), 'ctxmon-seg', 'other segments stay plain');
  controller.leave();
  const last = states[states.length - 1];
  assert.strictEqual(last.hoverKey, null, 'leave clears the outline');
  assert.strictEqual(last.tipKey, null, 'leave clears the tooltip');
  assert.strictEqual(pending, null, 'leave clears the pending timer');
});

check('delta chip signs and skips nulls', () => {
  const t = __test;
  assert.strictEqual(t.deltaLabel(5600, 8000), '+2.4k');
  assert.strictEqual(t.deltaLabel(8000, 8000), '0');
  assert.strictEqual(t.deltaLabel(9000, 8000), '-1k');
  assert.strictEqual(t.deltaLabel(null, 8000), null);
  assert.strictEqual(t.deltaLabel(5600, null), null);
  assert.strictEqual(t.deltaLabel('x', 8000), null);
});

check('sparkline geometry skips null token estimates', () => {
  const t = __test;
  assert.strictEqual(t.sparkData([100]), null, 'single point draws nothing');
  assert.strictEqual(t.sparkData([]), null);
  assert.strictEqual(t.sparkData([null, null]), null);
  const data = t.sparkData([1000, null, 3000, 2000]);
  assert(data, 'two finite points must draw');
  assert.strictEqual(data.points.split(' ').length, 3, 'null must skip its point');
});

check('status dots and role chips map the emitted values', () => {
  const t = __test;
  assert.strictEqual(t.statusDotClass('ok'), 'ctxmon-dot-ok');
  assert.strictEqual(t.statusDotClass('error'), 'ctxmon-dot-error');
  assert.strictEqual(t.statusDotClass('pending'), 'ctxmon-dot-pending');
  assert.strictEqual(t.statusDotClass('weird'), 'ctxmon-dot-pending');
  assert.strictEqual(t.roleClass('user'), 'user');
  assert.strictEqual(t.roleClass('assistant'), 'assistant');
  assert.strictEqual(t.roleClass('tool'), 'tool');
  assert.strictEqual(t.roleClass('system'), 'system');
  assert.strictEqual(t.roleClass('weird'), 'other');
});

check('tool schema size sorts and sharePercent floors a thin slice', () => {
  const t = __test;
  const big = { name: 'big', description: 'x'.repeat(100) };
  const small = { name: 'small', description: 'y' };
  assert(t.toolSizeBytes(big) > t.toolSizeBytes(small), 'size must differ');
  const rows = t.sortedTools([small, big]);
  assert.strictEqual(rows[0].tool.name, 'big', 'fattest schema first');
  assert.strictEqual(t.sharePercent(50, 200), 25);
  assert.strictEqual(t.sharePercent(1, 1000), 4, 'thin slice stays visible');
  assert.strictEqual(t.sharePercent(10, 0), 0);
});

check('raw share percent tiles a stacked bar without a floor', () => {
  const t = __test;
  assert.strictEqual(t.rawSharePercent(50, 200), 25);
  assert.strictEqual(t.rawSharePercent(0, 100), 0);
  assert.strictEqual(t.rawSharePercent(10, 0), 0, 'missing total draws no share');
  assert(Math.abs(t.rawSharePercent(1, 3) - 100 / 3) < 1e-9, 'no floor on a thin slice');
  let sum = 0;
  for (let i = 1; i <= 4; i++) sum += t.rawSharePercent(i, 10);
  assert(Math.abs(sum - 100) < 1e-9, 'shares tile 100');
});

// WCAG relative luminance and contrast helpers for the two card backgrounds.
function wcagLum(hex) {
  const body = hex.charAt(0) === '#' ? hex.slice(1) : hex;
  const chan = (offset) => {
    const v = parseInt(body.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
}
function contrastWith(hex, bg) {
  const l1 = wcagLum(hex);
  const l2 = wcagLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// CIE Lab (D65) for the CIE76 adjacent-distinctness measure.
function srgbToLab(hex) {
  const body = hex.charAt(0) === '#' ? hex.slice(1) : hex;
  const chan = (offset) => {
    const v = parseInt(body.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const r = chan(0), g = chan(2), b = chan(4);
  const x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = 0.0193339 * r + 0.1191920 * g + 0.9503041 * b;
  const f = (t) => t > Math.pow(6 / 29, 3) ? Math.cbrt(t) : t / (3 * Math.pow(6 / 29, 2)) + 4 / 29;
  const fx = f(x / 0.95047), fy = f(y), fz = f(z / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function dE76(hexA, hexB) {
  const a = srgbToLab(hexA), b = srgbToLab(hexB);
  return Math.sqrt(Math.pow(a[0] - b[0], 2) + Math.pow(a[1] - b[1], 2) + Math.pow(a[2] - b[2], 2));
}
function rgbDist255(hexA, hexB) {
  const chan = (hex, offset) => parseInt(hex.slice(offset, offset + 2), 16);
  const dr = chan(hexA, 1) - chan(hexB, 1);
  const dg = chan(hexA, 3) - chan(hexB, 3);
  const db = chan(hexA, 5) - chan(hexB, 5);
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

check('header bar palettes keep adjacent segments distinct and hold 3:1 contrast', () => {
  const t = __test;
  const palette = t.BAR_PALETTE;
  // Thresholds pin the measured design: the closest adjacent pair keeps 161
  // RGB distance and CIE dE76 78 across counts 1 to 36, so the assertions
  // carry a margin and still sit far above the old gradient level (8 RGB /
  // 4 dE) they replace.
  let worstDist = Infinity;
  let worstDE = Infinity;
  let worstLight = Infinity;
  let worstDark = Infinity;
  for (const kind of ['sec', 'tool']) {
    for (let count = 1; count <= 36; count++) {
      const colors = t.barColors(kind, palette, count);
      assert.deepStrictEqual(colors, t.barColors(kind, palette, count), 'colors must be deterministic');
      assert.strictEqual(colors.length, count, 'one color per segment');
      let prevHex = null;
      for (let i = 0; i < count; i++) {
        assert(colors[i].indexOf('var(--ctxmon-' + kind + '-' + i + ', #') === 0, 'var token pattern missing');
        const match = colors[i].match(/#([0-9a-f]{6})\)$/);
        assert(match, 'hex fallback missing');
        const hex = '#' + match[1];
        const light = contrastWith(hex, '#ffffff');
        const dark = contrastWith(hex, '#1d1f26');
        assert(light >= 3, 'light card contrast must hold at 3:1');
        assert(dark >= 3, 'dark card contrast must hold at 3:1');
        worstLight = Math.min(worstLight, light);
        worstDark = Math.min(worstDark, dark);
        if (prevHex !== null) {
          const dist = rgbDist255(prevHex, hex);
          const de = dE76(prevHex, hex);
          assert(dist >= 130, 'adjacent segments must stay clearly distinct in RGB distance');
          assert(de >= 60, 'adjacent segments must stay clearly distinct in CIE dE76');
          worstDist = Math.min(worstDist, dist);
          worstDE = Math.min(worstDE, de);
        }
        prevHex = hex;
      }
    }
  }
  console.log('  palette worst adjacent: RGB dist ' + worstDist.toFixed(1) +
    ', CIE dE76 ' + worstDE.toFixed(1) +
    ', contrast ' + worstLight.toFixed(2) + ' light / ' + worstDark.toFixed(2) + ' dark');
  assert.strictEqual(t.hslToHex(0, 100, 50), '#ff0000');
  assert.strictEqual(t.hslToHex(120, 100, 50), '#00ff00');
  assert.strictEqual(t.hslToHex(240, 100, 50), '#0000ff');
  assert.strictEqual(t.hslToHex(270, 100, 50), '#8000ff');
  assert.strictEqual(t.hslToHex(300, 100, 50), '#ff00ff');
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
  assert(text.indexOf('ctxmon-summary') >= 0, 'summary band missing');
  assert(text.indexOf('ctxmon-icon-btn') >= 0, 'search toggle missing');
  assert(text.indexOf('Search retained captures') >= 0, 'search toggle label missing');
  assert(text.indexOf('ctxmon-footer') >= 0, 'footer missing');
  assert(text.indexOf('"details"') < 0, 'nested dropdowns must be gone');
  assert(text.indexOf('SegmentedControl') < 0, 'tab control must be gone');
});

/** Find the first node of a component type in a shallow tree. Undefined when
 *  the type is absent. */
function findNode(node, typeName) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const found = findNode(node[i], typeName);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (node.type === typeName) return node;
  return findNode(node.props && node.props.children, typeName);
}

check('window scaling gate: displayed session equals focused session', () => {
  const t = __test;
  const baseQueries = {
    'hermes-context-monitor:health': {
      data: { capture_enabled: true, store: { requests: 1, payload_bytes: 10 } },
      error: null,
    },
    'hermes-context-monitor:sessions': { data: sessionsData, error: null },
    ['hermes-context-monitor:turns:' + SID]: {
      data: { session_id: SID, turns: [
        { api_request_id: 'r1', status: 'ok', started_at: 10.0,
          breakdown: { sequence: [{ role: 'user', chars: 4000 }] } },
      ] },
      error: null,
    },
    ['hermes-context-monitor:compactions:' + SID]: { data: { compactions: [] }, error: null },
  };
  // Displayed session is the focused session: the window size reaches the
  // attempts panel and every usage bar of the panel.
  host.state.focusedSessionId.set(SID);
  globalThis.__CTXMON_QUERIES = Object.assign({}, baseQueries, {
    ['hermes-context-monitor:breakdown:' + SID]: { data: { context_max: 200000 }, error: null },
  });
  let tree = t.ContextMonitorPage();
  let attemptsNode = findNode(tree, 'AttemptsPanel');
  assert(attemptsNode !== undefined, 'attempts panel missing');
  assert.strictEqual(attemptsNode.props.contextMax, 200000,
    'the focused displayed session scales against the window');
  let usageNode = findNode(t.AttemptsPanel(attemptsNode.props), 'UsageBar');
  assert(usageNode !== undefined, 'usage bar missing from the attempts panel');
  assert.strictEqual(usageNode.props.contextMax, 200000,
    'the window size reaches the usage bars');
  // Displayed session differs from the focused session: the window stays out
  // even though the focused session reports one.
  host.state.focusedSessionId.set(CHILD_SID);
  globalThis.__CTXMON_QUERIES['hermes-context-monitor:breakdown:' + CHILD_SID] =
    { data: { context_max: 50000 }, error: null };
  tree = t.ContextMonitorPage();
  attemptsNode = findNode(tree, 'AttemptsPanel');
  assert(attemptsNode !== undefined, 'attempts panel missing');
  assert.strictEqual(attemptsNode.props.contextMax, 0,
    'a pinned other session keeps self-relative bars');
  usageNode = findNode(t.AttemptsPanel(attemptsNode.props), 'UsageBar');
  assert.strictEqual(usageNode.props.contextMax, 0,
    'the usage bars stay self-relative for a pinned other session');
  // Focused session but no window size: self-relative.
  host.state.focusedSessionId.set(SID);
  delete globalThis.__CTXMON_QUERIES['hermes-context-monitor:breakdown:' + SID];
  tree = t.ContextMonitorPage();
  attemptsNode = findNode(tree, 'AttemptsPanel');
  assert.strictEqual(attemptsNode.props.contextMax, 0,
    'an unknown window keeps self-relative bars');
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
  assert(css.indexOf(':focus-visible') >= 0, 'focus outline missing');
  assert(css.indexOf('tabular-nums') >= 0, 'tabular numerals missing');
  assert(css.indexOf('ctxmon-dot-ok') >= 0, 'status dot token missing');
  assert(css.indexOf('ctxmon-overlay') >= 0, 'search overlay missing');
  assert(css.indexOf('var(--ui-green, #1f8a65)') >= 0, 'semantic hex fallback missing');
  assert(css.indexOf('.ctxmon-segtrack') >= 0, 'segment track rule missing');
  assert(css.indexOf('.ctxmon-seg-on') >= 0, 'segment outline rule missing');
  assert(css.indexOf('.ctxmon-segtip') >= 0, 'segment tooltip rule missing');
  assert(css.indexOf('.ctxmon-headerbar') >= 0, 'header bar rule missing');
  assert(css.indexOf('.ctxmon-ribbon') >= 0, 'row ribbon rule missing');
  // The picker panel carries generous sizing so grouped rows read without
  // truncation (wave 20 operator note).
  const panelLines = css.split('\n').filter(function (line) {
    return line.indexOf('.ctxmon-picker-panel {') === 0;
  });
  assert.strictEqual(panelLines.length, 1, 'one picker panel rule');
  assert(panelLines[0].indexOf('min-width: 340px') >= 0, 'panel min width 340 missing');
  assert(panelLines[0].indexOf('max-width: 520px') >= 0, 'panel max width 520 missing');
  assert(panelLines[0].indexOf('max-height: 440px') >= 0, 'panel max height 440 missing');
  // Rows stretch to the panel width minus their indent. An explicit full
  // width plus an indent margin overruns the panel (wave 21 operator report).
  const prowLines = css.split('\n').filter(function (line) {
    return line.indexOf('.ctxmon-prow {') === 0;
  });
  assert.strictEqual(prowLines.length, 1, 'one picker row rule');
  assert(prowLines[0].indexOf('width: 100%') === -1, 'row must stretch, not carry an explicit width');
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
  assert(sections.indexOf('identity') >= 0, 'section label missing');
  assert(sections.indexOf('100 chars') >= 0, 'section chars missing');
  assert(sections.indexOf('~25 tok') >= 0, 'section token estimate missing');
  assert(sections.indexOf('ShareBar') < 0, 'section share bar must be gone');
  assert(sections.indexOf('ctxmon-pct') < 0, 'visible percent must be gone');
  const sectionsTree = t.SectionsPanel({ detail: detail });
  assert(sectionsTree.props.headerBar, 'sections header bar missing');
  assert.strictEqual(sectionsTree.props.headerBar.type, 'SegmentBar', 'header bar must be the shared segment bar');
  assert.strictEqual(sectionsTree.props.headerBar.props.className, 'ctxmon-headerbar', 'header bar class missing');
  assert.strictEqual(sectionsTree.props.headerBar.props.segments.length, 1, 'one segment per section');
  assert.strictEqual(sectionsTree.props.headerBar.props.segments[0].label, 'identity', 'section label missing from the header bar');
  assert.strictEqual(sectionsTree.props.headerBar.props.segments[0].percent, 100, 'single section fills the bar');
  assert(sectionsTree.props.headerBar.props.segments[0].color.indexOf('var(--ctxmon-sec-0, #') === 0, 'section hue family token missing');
  const tools = JSON.stringify(t.ToolsPanel({ detail: detail }));
  assert(tools.indexOf('Tools sent') >= 0, 'tools title missing');
  assert(tools.indexOf('terminal') >= 0, 'tool name missing');
  assert(tools.indexOf('1 chars') >= 0, 'description chars missing');
  assert(tools.indexOf('1 params') >= 0, 'parameter count missing');
  assert(tools.indexOf('ShareBar') < 0, 'tool share bar must be gone');
  assert(tools.indexOf('ctxmon-pct') < 0, 'visible percent must be gone');
  const toolsTree = t.ToolsPanel({ detail: detail });
  assert(toolsTree.props.headerBar, 'tools header bar missing');
  assert.strictEqual(toolsTree.props.headerBar.type, 'SegmentBar', 'header bar must be the shared segment bar');
  assert.strictEqual(toolsTree.props.headerBar.props.className, 'ctxmon-headerbar', 'header bar class missing');
  assert.strictEqual(toolsTree.props.headerBar.props.segments.length, 1, 'one segment per tool');
  assert.strictEqual(toolsTree.props.headerBar.props.segments[0].label, 'terminal', 'tool name missing from the header bar');
  assert.strictEqual(toolsTree.props.headerBar.props.segments[0].percent, 100, 'largest schema fills the bar');
  // The bars clear when the capture carries no rows, so switching from a
  // request with tools to one without never leaves the old bar behind.
  assert.strictEqual(t.ToolsPanel({ detail: { tools: [] } }).props.headerBar, null, 'the tools bar clears on an empty capture');
  assert.strictEqual(t.SectionsPanel({ detail: { sections: [] } }).props.headerBar, null, 'the sections bar clears on an empty capture');
  const cappedTools = JSON.stringify(t.ToolsPanel({ detail: { tools: [], tool_count: 30 } }));
  assert(cappedTools.indexOf('host capped the hook payload') >= 0, 'the capped note names the host cap');
  const plainTools = JSON.stringify(t.ToolsPanel({ detail: { tools: [], tool_count: 0 } }));
  assert(plainTools.indexOf('No tool schemas in this capture.') >= 0, 'the empty note stays for a zero-tool capture');
  assert(toolsTree.props.headerBar.props.segments[0].color.indexOf('var(--ctxmon-tool-0, #') === 0, 'tool hue family token missing');
  const messages = JSON.stringify(t.MessagesPanel({ detail: detail }));
  assert(messages.indexOf('Messages') >= 0, 'messages title missing');
  assert(messages.indexOf('ctxmon-role-user') >= 0, 'role chip missing');
  const raw = JSON.stringify(t.RawPanel({ detail: detail }));
  assert(raw.indexOf('Raw capture') >= 0, 'raw title missing');
  assert(sections.indexOf('"details"') < 0, 'panels must not be dropdowns');
});

check('panel renders the header bar slot below the head', () => {
  const t = __test;
  const panel = t.Panel({
    title: 'Panel',
    headerBar: jsx(t.SegmentBar, { className: 'ctxmon-headerbar', segments: [] }),
    children: 'body',
  });
  assert.strictEqual(panel.type, 'section');
  const children = panel.props.children;
  assert.strictEqual(children.length, 3, 'head, header bar, body');
  assert.strictEqual(children[0].props.className, 'ctxmon-panel-head');
  assert.strictEqual(children[1].type, 'SegmentBar', 'header bar sits below the head');
  assert.strictEqual(children[2].props.className, 'ctxmon-panel-body');
  const plain = t.Panel({ title: 'Panel', children: 'body' });
  assert.strictEqual(plain.props.children[1], null, 'no header bar slot without a bar');
});

check('sections header bar tiles the prompt shares', () => {
  const t = __test;
  const tree = t.SectionsPanel({ detail: { sections: [
    { label: 'identity', start: 0, end: 100, text: 'x' },
    { label: 'memory', start: 100, end: 300, text: 'y' },
  ] } });
  const segments = tree.props.headerBar.props.segments;
  assert.strictEqual(segments.length, 2, 'one segment per section');
  assert.strictEqual(segments[0].label, 'identity', 'section label missing');
  assert.strictEqual(segments[1].label, 'memory', 'section label missing');
  assert(Math.abs(segments[0].percent - 100 / 3) < 1e-9, 'identity share of prompt chars');
  assert(Math.abs(segments[1].percent - 200 / 3) < 1e-9, 'memory share of prompt chars');
  assert(Math.abs(segments[0].percent + segments[1].percent - 100) < 1e-9, 'shares tile 100');
  assert(segments[0].color.indexOf('var(--ctxmon-sec-0, #') === 0, 'first step token');
  assert(segments[1].color.indexOf('var(--ctxmon-sec-1, #') === 0, 'second step token');
  const empty = t.SectionsPanel({ detail: { sections: [] } });
  assert.strictEqual(empty.props.headerBar, null, 'no header bar without sections');
});

check('tools header bar measures against the largest schema', () => {
  const t = __test;
  const big = { name: 'big', description: 'x'.repeat(100) };
  const small = { name: 'small', description: 'y'.repeat(50) };
  const tree = t.ToolsPanel({ detail: { tools: [small, big] } });
  const segments = tree.props.headerBar.props.segments;
  assert.strictEqual(segments[0].label, 'big', 'largest schema first');
  assert.strictEqual(segments[0].percent, 100, 'largest schema fills its share');
  assert(segments[1].percent > 0 && segments[1].percent < 100, 'smaller schema stays proportional');
  assert.strictEqual(segments[1].label, 'small', 'tool label missing');
  assert(segments[1].color.indexOf('var(--ctxmon-tool-1, #') === 0, 'second step token');
  const empty = t.ToolsPanel({ detail: { tools: [] } });
  assert.strictEqual(empty.props.headerBar, null, 'no header bar without tools');
});

/** Collect every row button of a shallow tree, in order. */
function collectRows(node, out, prefix) {
  const want = prefix || 'ctxmon-row';
  if (node === null || node === undefined || node === false || node === true) return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) collectRows(node[i], out, prefix);
    return out;
  }
  if (typeof node !== 'object' || !node.type) return out;
  const props = node.props || {};
  if (node.type === 'button' && typeof props.className === 'string' &&
      props.className.indexOf(want) === 0) {
    out.push(node);
  }
  collectRows(props.children, out, prefix);
  return out;
}

// Like collectRows but for any node type carrying the class prefix, so
// header divs and other non-button chrome can be asserted on too.
function collectNodes(node, out, prefix) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) collectNodes(node[i], out, prefix);
    return out;
  }
  if (typeof node !== 'object' || !node.type) return out;
  const props = node.props || {};
  if (typeof props.className === 'string' && props.className.indexOf(prefix) === 0) {
    out.push(node);
  }
  collectNodes(props.children, out, prefix);
  return out;
}

check('row ribbons match the header bar segment colors', () => {
  const t = __test;
  const detail = {
    sections: [
      { label: 'identity', start: 0, end: 100, text: 'x' },
      { label: 'memory', start: 100, end: 300, text: 'y' },
      { label: 'profile', start: 300, end: 500, text: 'z' },
    ],
    tools: [
      { name: 'big', description: 'x'.repeat(100), parameters: { properties: { a: {} } } },
      { name: 'small', description: 'y', parameters: { properties: {} } },
    ],
  };
  const secTree = t.SectionsPanel({ detail: detail });
  const secSegs = secTree.props.headerBar.props.segments;
  const secRows = collectRows(secTree, []);
  assert.strictEqual(secRows.length, 3, 'one ribbon per section row');
  for (let i = 0; i < secRows.length; i++) {
    const ribbon = secRows[i].props.children[0];
    assert.strictEqual(ribbon.type, 'RowRibbon', 'section row ribbon missing');
    assert.strictEqual(ribbon.props.color, secSegs[i].color, 'ribbon must equal the header bar segment color');
  }
  const toolTree = t.ToolsPanel({ detail: detail });
  const toolSegs = toolTree.props.headerBar.props.segments;
  const toolRows = collectRows(toolTree, []);
  assert.strictEqual(toolRows.length, 2, 'one ribbon per tool row');
  for (let i = 0; i < toolRows.length; i++) {
    const ribbon = toolRows[i].props.children[0];
    assert.strictEqual(ribbon.type, 'RowRibbon', 'tool row ribbon missing');
    assert.strictEqual(ribbon.props.color, toolSegs[i].color, 'ribbon must equal the header bar segment color');
  }
  // The ribbon stays the first child, so the row facts keep their order.
  assert.strictEqual(secRows[0].props.children[1].props.className, 'ctxmon-label', 'label must follow the ribbon');
  assert.strictEqual(toolRows[0].props.children[1].props.className, 'ctxmon-label ctxmon-mono', 'tool label must follow the ribbon');
  const empty = t.SectionsPanel({ detail: { sections: [] } });
  assert.strictEqual(collectRows(empty, []).length, 0, 'no rows without sections');
});

check('request rows carry no native title tooltip', () => {
  const t = __test;
  const tree = t.AttemptsPanel({
    onSelect: () => {},
    selectedId: 'r2',
    session: { session_id: SID },
    titles: {},
    turns: [
      { api_request_id: 'r1', status: 'ok', started_at: 10.0, model: 'm', duration_ms: 900, breakdown: { system: 40, user: 60 } },
      { api_request_id: 'r2', status: 'ok', started_at: 11.0, model: 'm', duration_ms: 800, tool_count: 2, message_count: 4 },
    ],
  });
  const rows = collectRows(tree, [], 'ctxmon-arow');
  assert.strictEqual(rows.length, 2, 'one row per turn');
  for (let i = 0; i < rows.length; i++) {
    assert.strictEqual(rows[i].props.title, undefined, 'request rows must not carry a title tooltip');
    assert.strictEqual(typeof rows[i].props.onClick, 'function', 'row selection stays wired');
    assert.strictEqual(rows[i].props.children.length, 3, 'row facts and usage bar stay in place');
  }
  assert(rows[1].props.className.indexOf('ctxmon-arow-on') >= 0, 'selection still marks the row');
  // The wave 14 segment hover stays untouched: same delay constant, same rules.
  assert.strictEqual(t.TOOLTIP_DELAY_MS, 1000, 'segment tooltip delay must stay 1000 ms');
  assert(__test.PLUGIN_CSS.indexOf('.ctxmon-seg-on') >= 0, 'segment outline rule must stay');
  assert(__test.PLUGIN_CSS.indexOf('.ctxmon-segtip') >= 0, 'segment tooltip rule must stay');
});

check('raw panel carries the copy button only with a capture', () => {
  const t = __test;
  const withDetail = JSON.stringify(t.RawPanel({ detail: { a: 1 } }));
  assert(withDetail.indexOf('ctxmon-copy-btn') >= 0, 'copy button missing');
  assert(withDetail.indexOf('Copy') >= 0, 'copy button label missing');
  assert(withDetail.indexOf('Copy the raw capture as JSON') >= 0, 'copy button title missing');
  const noDetail = JSON.stringify(t.RawPanel({}));
  assert(noDetail.indexOf('ctxmon-copy-btn') < 0, 'no copy button without a capture');
  assert(noDetail.indexOf('No capture selected') >= 0, 'empty caption present');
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
  assert(text.indexOf('-60k') >= 0, 'saved chip missing');
  assert(text.indexOf('12 msgs') >= 0, 'removed count missing');
});

check('compaction diff helper compares by JSON content', () => {
  const t = __test;
  const before = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
  ];
  const after = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '[CONTEXT COMPACTION summary body]' },
    { role: 'user', content: '[STILL IN PROGRESS restated]' },
  ];
  const diff = t.compactionDiff(before, after);
  assert.strictEqual(diff.kept.length, 2, 'kept = messages in after missing from before');
  assert.strictEqual(diff.discarded.length, 2, 'discarded = messages in before missing from after');
  assert.strictEqual(diff.kept[0].content, '[CONTEXT COMPACTION summary body]');
  assert.strictEqual(diff.discarded[0].content, 'old question');
  assert.strictEqual(t.messageMarker({ role: 'user', content: '[CONTEXT COMPACTION x]' }), 'summary');
  assert.strictEqual(t.messageMarker({ role: 'user', content: '[STILL IN PROGRESS x]' }), 'restated');
  assert.strictEqual(t.messageMarker({ role: 'user', content: 'plain' }), null);
  assert.strictEqual(t.messageMarker({ role: 'user', content: 'CONTEXT COMPACTION x' }), null, 'no bracket hits zero rows');
  assert.strictEqual(t.messageMarker({ role: 'user', content: [{ t: 1 }] }), null, 'list content never fails');
  assert.strictEqual(t.findSummaryMessage(after).content, '[CONTEXT COMPACTION summary body]');
  assert.strictEqual(t.findSummaryMessage(before), null, 'missing marker falls back to the diff');
  assert.strictEqual(t.findSummaryMessage(null), null);
  assert.deepStrictEqual(t.compactionDiff(null, undefined), { kept: [], discarded: [] });
});

check('compaction summary extraction: clean marker and embedded block', () => {
  const t = __test;
  // Stage one keeps the wave 13 rule: content starts with the marker.
  const clean = { role: 'user', content: '[CONTEXT COMPACTION intro]\nsummary body\n--- END OF CONTEXT SUMMARY ---\n' };
  assert.strictEqual(t.messageMarker(clean), 'summary');
  assert.strictEqual(t.findSummaryMessage([clean]).content, clean.content);
  // Stage two: the embedded block in a carrier message. Extraction runs from
  // the marker to the end marker, trimmed of trailing whitespace.
  const carrier = {
    role: 'assistant',
    content: '[PRIOR CONTEXT tail]\n[END OF PRIOR CONTEXT delimiter]\n\n' +
      '[CONTEXT COMPACTION intro]\nsummary body\n' +
      '--- END OF CONTEXT SUMMARY --- respond below ---\n' +
      '[STILL IN PROGRESS restated]\n',
  };
  assert.strictEqual(t.messageMarker(carrier), null, 'embedded content never starts with the marker');
  const text = t.extractEmbeddedSummary(carrier.content);
  assert.strictEqual(text, '[CONTEXT COMPACTION intro]\nsummary body', 'extraction cuts at the end marker');
  assert(text.indexOf('STILL IN PROGRESS') < 0, 'the restated request stays out');
  // No end marker: the first structural head at a line start ends it.
  const noTail = { role: 'assistant', content: '[CONTEXT COMPACTION intro]\nsummary body\n[STILL IN PROGRESS restated]\nmore\n' };
  assert.strictEqual(t.extractEmbeddedSummary(noTail.content), '[CONTEXT COMPACTION intro]\nsummary body');
  // Mid-line quotes never end an extraction, with or without the end marker.
  const quotedNoTail = '[CONTEXT COMPACTION intro] `quoted [STILL IN PROGRESS x]` body\nmore\n';
  assert.strictEqual(t.extractEmbeddedSummary(quotedNoTail), '[CONTEXT COMPACTION intro] `quoted [STILL IN PROGRESS x]` body\nmore');
  const quotedTail = '[CONTEXT COMPACTION intro] body `quoted [STILL IN PROGRESS x]`\n--- END OF CONTEXT SUMMARY ---\nrest\n';
  assert.strictEqual(t.extractEmbeddedSummary(quotedTail), '[CONTEXT COMPACTION intro] body `quoted [STILL IN PROGRESS x]`');
  // Neither boundary: the rest of the content.
  assert.strictEqual(t.extractEmbeddedSummary('x [CONTEXT COMPACTION intro] tail'), '[CONTEXT COMPACTION intro] tail');
  // Non-string content and a missing marker never extract.
  assert.strictEqual(t.extractEmbeddedSummary(null), null);
  assert.strictEqual(t.extractEmbeddedSummary([{ t: 1 }]), null);
  assert.strictEqual(t.extractEmbeddedSummary('plain'), null);
  // Role filter: tool results quote old blocks and never match.
  const toolRow = { role: 'tool', content: '[CONTEXT COMPACTION old block]\n--- END OF CONTEXT SUMMARY ---\n' };
  assert.strictEqual(t.findEmbeddedSummary([toolRow]), null, 'tool role must not match');
  assert.strictEqual(t.findEmbeddedSummary([{ role: 'user', content: 'plain question' }]), null, 'no marker means no summary');
  assert.strictEqual(t.findEmbeddedSummary([]), null);
  assert.strictEqual(t.findEmbeddedSummary(null), null);
  // First match in order wins across the three carrier roles.
  const sysRow = { role: 'system', content: '[CONTEXT COMPACTION sys intro]\nsys body' };
  assert.strictEqual(t.findEmbeddedSummary([toolRow, sysRow, carrier]), sysRow.content);
  assert.strictEqual(t.findEmbeddedSummary([carrier]).indexOf('[CONTEXT COMPACTION'), 0);
  // The boundary set carries the live-DB facts.
  assert.deepStrictEqual(t.STRUCTURAL_HEADS, ['[STILL IN PROGRESS', '[ARCHIVE', '[Context Recovery', '[END OF']);
  assert.strictEqual(t.SUMMARY_END_MARKER, '--- END OF CONTEXT SUMMARY');
  assert.strictEqual(t.findLineStartHead('a\n[STILL IN PROGRESS b]', 0, '[STILL IN PROGRESS'), 2);
  assert.strictEqual(t.findLineStartHead('a [STILL IN PROGRESS b]', 0, '[STILL IN PROGRESS'), -1);
});

check('compaction detail shows the summary or an explicit empty state', () => {
  const t = __test;
  globalThis.__CTXMON_QUERIES = {
    'hermes-context-monitor:compaction-detail:6': {
      data: { summary: '[CONTEXT COMPACTION intro] summary body', kept: [{ role: 'user', content: 'kept msg' }], discarded: [] },
      error: null,
    },
    'hermes-context-monitor:compaction-detail:1': {
      data: { summary: null, kept: [], discarded: [] },
      error: null,
    },
  };
  const withSummary = JSON.stringify(t.CompactionDetail({ row: { id: 6 } }));
  assert(withSummary.indexOf('Committed summary') >= 0, 'summary label missing');
  assert(withSummary.indexOf('summary body') >= 0, 'embedded summary text missing');
  assert(withSummary.indexOf('kept 1') >= 0, 'kept count missing');
  assert(withSummary.indexOf('discarded 0') >= 0, 'discarded count missing');
  const empty = JSON.stringify(t.CompactionDetail({ row: { id: 1 } }));
  assert(empty.indexOf('Summary not captured for this compaction.') >= 0, 'explicit empty state missing');
  assert(empty.indexOf('Committed summary') < 0, 'no summary label without a summary');
  assert(empty.indexOf('kept 0') >= 0, 'diff counts stay as secondary content');
  globalThis.__CTXMON_QUERIES = {};
});

check('compaction link row draws links and plain nulls', () => {
  const t = __test;
  const jumpCalls = [];
  const onJump = (sid, rid) => jumpCalls.push([sid, rid]);
  const before = JSON.stringify(t.CompactionLink({ label: 'before', link: { api_request_id: 'r10', session_id: 's1', index: 10 }, onJump }));
  assert(before.indexOf('before #10') >= 0, 'link label missing');
  const nullAfter = JSON.stringify(t.CompactionLink({ label: 'after', link: null, onJump }));
  assert(nullAfter.indexOf('after: none') >= 0, 'null after must draw plain text');
  assert(nullAfter.indexOf('button') < 0, 'null link must not be a button');
  const tree = t.CompactionLink({ label: 'before', link: { api_request_id: 'r10', session_id: 's1', index: 10 }, onJump });
  tree.props.onClick();
  assert.deepStrictEqual(jumpCalls, [['s1', 'r10']], 'click must pin the session and select the request');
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

// -- session picker -----------------------------------------------------------

const PICKER_NOW = 1767960000;
const PICKER_ROOT_A = '20261210_090000_aaaa11';
const PICKER_ROOT_B = '20261209_080000_bb2222';
const PICKER_PRE = '20261208_070000_cc3333';
const PICKER_CHILD_A = 'bg_child0001';
const PICKER_CHILD_B = 'bg_child0002';

// The frozen /sessions shape: parent_session_id, child_subagent_id,
// child_role, children, and lineage on each row. ROOT_B and PRE share a
// compaction lineage, so the picker must chain them as one group. The last
// row is an empty compression row that the picker must exclude.
const pickerSessions = [
  {
    session_id: PICKER_ROOT_A, request_count: 12, first_seen: PICKER_NOW - 40000,
    last_activity: PICKER_NOW - 300, parent_session_id: null,
    child_subagent_id: null, child_role: null,
    children: [PICKER_CHILD_A], lineage: [PICKER_ROOT_A],
  },
  {
    session_id: PICKER_CHILD_A, request_count: 3, first_seen: PICKER_NOW - 20000,
    last_activity: PICKER_NOW - 600, parent_session_id: PICKER_ROOT_A,
    child_subagent_id: 'sub_7', child_role: 'reviewer',
    children: [], lineage: [PICKER_CHILD_A],
  },
  {
    session_id: PICKER_PRE, request_count: 8, first_seen: PICKER_NOW - 120000,
    last_activity: PICKER_NOW - 90000, parent_session_id: null,
    child_subagent_id: null, child_role: null,
    children: [], lineage: [PICKER_PRE, PICKER_ROOT_B],
  },
  {
    session_id: PICKER_ROOT_B, request_count: 40, first_seen: PICKER_NOW - 90000,
    last_activity: PICKER_NOW - 7200, parent_session_id: null,
    child_subagent_id: null, child_role: null,
    children: [PICKER_CHILD_B], lineage: [PICKER_PRE, PICKER_ROOT_B],
  },
  {
    session_id: PICKER_CHILD_B, request_count: 5, first_seen: PICKER_NOW - 30000,
    last_activity: PICKER_NOW - 1800, parent_session_id: PICKER_ROOT_B,
    child_subagent_id: 'sub_9', child_role: 'worker',
    children: [], lineage: [PICKER_CHILD_B],
  },
  {
    session_id: '', request_count: 1, first_seen: PICKER_NOW - 100,
    last_activity: PICKER_NOW - 100, parent_session_id: null,
    children: [], lineage: [''],
  },
];
const pickerTitles = {
  [PICKER_PRE]: 'Legacy convo',
  [PICKER_ROOT_A]: 'Deploy plan',
};

check('groupTitle inherits titles across the compaction lineage', () => {
  const t = __test;
  // Own title wins, even over an older titled lineage member.
  assert.strictEqual(t.groupTitle([PICKER_ROOT_A], pickerTitles, PICKER_ROOT_A), 'Deploy plan');
  assert.strictEqual(t.groupTitle([PICKER_PRE, PICKER_ROOT_A], pickerTitles, PICKER_ROOT_A), 'Deploy plan');
  // No own title: the first titled lineage member wins, oldest first.
  assert.strictEqual(t.groupTitle([PICKER_PRE, 'untitled_x'], pickerTitles, 'untitled_x'), 'Legacy convo');
  assert.strictEqual(t.groupTitle([PICKER_PRE, PICKER_ROOT_A], pickerTitles, 'untitled_x'), 'Legacy convo');
  // No titled member: null.
  assert.strictEqual(t.groupTitle([PICKER_ROOT_A], {}, PICKER_ROOT_A), null);
  // Defensive: a missing lineage still honors the own title.
  assert.strictEqual(t.groupTitle(null, pickerTitles, PICKER_ROOT_A), 'Deploy plan');
  assert.strictEqual(t.groupTitle(undefined, pickerTitles, 'untitled_x'), null);
});

check('relTime formats relative last-activity labels', () => {
  const t = __test;
  assert.strictEqual(t.relTime(PICKER_NOW - 30, PICKER_NOW), 'just now');
  assert.strictEqual(t.relTime(PICKER_NOW - 300, PICKER_NOW), '5m ago');
  assert.strictEqual(t.relTime(PICKER_NOW - 3599, PICKER_NOW), '59m ago');
  assert.strictEqual(t.relTime(PICKER_NOW - 3600, PICKER_NOW), '1h ago');
  assert.strictEqual(t.relTime(PICKER_NOW - 7200, PICKER_NOW), '2h ago');
  assert.strictEqual(t.relTime(PICKER_NOW - 86399, PICKER_NOW), '23h ago');
  assert.strictEqual(t.relTime(PICKER_NOW - 86400, PICKER_NOW), '1d ago');
  assert.strictEqual(t.relTime(PICKER_NOW - 259200, PICKER_NOW), '3d ago');
  assert.strictEqual(t.relTime(PICKER_NOW + 100, PICKER_NOW), 'just now', 'a future stamp clamps to now');
  assert.strictEqual(t.relTime(null, PICKER_NOW), '');
  assert.strictEqual(t.relTime('x', PICKER_NOW), '');
  assert.strictEqual(t.relTime(NaN, PICKER_NOW), '');
});

check('sessionTree nests children under parents and chains lineage groups', () => {
  const t = __test;
  const rows = t.sessionTree(pickerSessions, pickerTitles, PICKER_NOW);
  assert.strictEqual(rows.length, 5, 'the empty session_id row is excluded');
  // The standalone root leads by recency and carries the resolved title.
  assert.strictEqual(rows[0].session_id, PICKER_ROOT_A);
  assert.strictEqual(rows[0].depth, 0);
  assert.strictEqual(rows[0].is_child, false);
  assert.strictEqual(rows[0].is_member, false);
  assert.strictEqual(rows[0].label, 'Deploy plan');
  assert.strictEqual(rows[0].title, 'Deploy plan');
  assert.strictEqual(rows[0].request_count, 12);
  assert.strictEqual(rows[0].rel_time, '5m ago');
  assert.strictEqual(rows[0].rotated, false);
  assert.strictEqual(rows[0].group_id, null);
  assert.strictEqual(rows[0].group_size, 0);
  // The child nests directly under its parent and carries the child facts.
  assert.strictEqual(rows[1].session_id, PICKER_CHILD_A);
  assert.strictEqual(rows[1].depth, 1);
  assert.strictEqual(rows[1].is_child, true);
  assert.strictEqual(rows[1].parent_session_id, PICKER_ROOT_A);
  assert.strictEqual(rows[1].child_subagent_id, 'sub_7');
  assert.strictEqual(rows[1].child_role, 'reviewer');
  assert.strictEqual(rows[1].parent_label, 'Deploy plan');
  assert.strictEqual(rows[1].request_count, 3);
  assert.strictEqual(rows[1].rel_time, '10m ago');
  // The lineage group chains oldest first under the shared title.
  assert.strictEqual(rows[2].session_id, PICKER_PRE);
  assert.strictEqual(rows[2].depth, 1);
  assert.strictEqual(rows[2].is_member, true);
  assert.strictEqual(rows[2].is_group_first, true);
  assert.strictEqual(rows[2].group_size, 2);
  assert.strictEqual(rows[2].group_label, 'Legacy convo');
  assert.strictEqual(rows[2].label, 'cc3333');
  assert.strictEqual(rows[2].title, 'Legacy convo');
  assert.strictEqual(rows[2].request_count, 8);
  assert.strictEqual(rows[2].rel_time, '1d ago');
  // The successor follows, keeps the inherited title, and names its predecessor.
  assert.strictEqual(rows[3].session_id, PICKER_ROOT_B);
  assert.strictEqual(rows[3].depth, 1);
  assert.strictEqual(rows[3].is_member, true);
  assert.strictEqual(rows[3].is_group_first, false);
  assert.strictEqual(rows[3].rotated, true);
  assert.strictEqual(rows[3].predecessor_label, 'cc3333');
  assert.strictEqual(rows[3].title, 'Legacy convo');
  assert.strictEqual(rows[3].label, 'bb2222');
  assert.strictEqual(rows[3].request_count, 40);
  assert.strictEqual(rows[3].rel_time, '2h ago');
  assert.strictEqual(rows[2].group_id, rows[3].group_id, 'both members share the group key');
  assert(typeof rows[2].group_id === 'string' && rows[2].group_id.length > 0, 'group key present');
  // The child of the group's newest member nests one level deeper.
  assert.strictEqual(rows[4].session_id, PICKER_CHILD_B);
  assert.strictEqual(rows[4].depth, 2);
  assert.strictEqual(rows[4].is_child, true);
  assert.strictEqual(rows[4].parent_label, 'Legacy convo');
  assert.strictEqual(rows[4].rel_time, '30m ago');
  for (let i = 0; i < rows.length; i++) {
    assert(rows[i].session_id !== '', 'empty rows must be excluded');
    assert.strictEqual(typeof rows[i].request_count, 'number', 'request count on every row');
    assert(typeof rows[i].rel_time === 'string' && rows[i].rel_time.length > 0, 'relative time on every row');
  }
  // Defensive: an older backend without the new keys never crashes the tree.
  const legacy = t.sessionTree([
    { session_id: 'legacy_1', request_count: 2, last_activity: PICKER_NOW - 60 },
    { session_id: '', request_count: 0, last_activity: PICKER_NOW },
  ], {}, PICKER_NOW);
  assert.strictEqual(legacy.length, 1, 'legacy rows render without the new keys');
  assert.strictEqual(legacy[0].rel_time, '1m ago');
  assert.strictEqual(legacy[0].rotated, false);
  assert.strictEqual(legacy[0].is_child, false);
  assert.strictEqual(legacy[0].is_member, false);
  assert.deepStrictEqual(t.sessionTree(null, null, PICKER_NOW), []);
});

check('sessionTree ranks a lineage group by its newest member', () => {
  const t = __test;
  const stale = {
    session_id: 'stale_1', request_count: 1, last_activity: PICKER_NOW - 500000,
    parent_session_id: null, children: [], lineage: ['stale_1'],
  };
  const chainOld = {
    session_id: 'chain_a', request_count: 2, last_activity: PICKER_NOW - 400000,
    parent_session_id: null, children: [], lineage: ['chain_a', 'chain_b'],
  };
  const chainNew = {
    session_id: 'chain_b', request_count: 3, last_activity: PICKER_NOW - 100,
    parent_session_id: null, children: [], lineage: ['chain_a', 'chain_b'],
  };
  const rows = t.sessionTree([stale, chainOld, chainNew], {}, PICKER_NOW);
  // The group outranks the stale standalone because its newest member is
  // recent; inside the chain the oldest member still renders first.
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows[0].session_id, 'chain_a');
  assert.strictEqual(rows[0].is_group_first, true);
  assert.strictEqual(rows[1].session_id, 'chain_b');
  assert.strictEqual(rows[1].is_group_first, false);
  assert.strictEqual(rows[2].session_id, 'stale_1');
  assert.strictEqual(rows[2].is_member, false);
});

check('SessionPicker renders the trigger, the panel, and row selection', () => {
  const t = __test;
  const rows = t.sessionTree(pickerSessions, pickerTitles, PICKER_NOW);
  const calls = [];
  const onSelect = (sid) => calls.push(sid);
  const props = {
    currentCount: 12,
    currentLabel: 'Deploy plan',
    focusedId: PICKER_ROOT_A,
    onToggle: () => {},
    onSelect: onSelect,
    rows: rows,
    selectedId: PICKER_ROOT_A,
  };
  // Closed: the trigger only, no panel.
  const closed = t.SessionPicker(Object.assign({ open: false }, props));
  assert(JSON.stringify(closed).indexOf('ctxmon-picker-trigger') >= 0, 'trigger missing');
  assert(JSON.stringify(closed).indexOf('ctxmon-picker-panel') < 0, 'no panel while closed');
  const closedTriggers = collectRows(closed, [], 'ctxmon-picker-trigger');
  assert.strictEqual(closedTriggers.length, 1, 'one trigger');
  assert.strictEqual(closedTriggers[0].props['aria-expanded'], false, 'trigger collapsed while closed');
  assert.strictEqual(closedTriggers[0].props['aria-haspopup'], 'listbox', 'trigger carries listbox semantics');
  assert(JSON.stringify(closedTriggers[0]).indexOf('Deploy plan') >= 0, 'trigger shows the current label');
  assert(JSON.stringify(closedTriggers[0]).indexOf('12 req') >= 0, 'trigger shows the request count');
  // Open: the panel lists one option row per session.
  const openTree = t.SessionPicker(Object.assign({ open: true }, props));
  const openText = JSON.stringify(openTree);
  assert(openText.indexOf('ctxmon-picker-panel') >= 0, 'panel missing while open');
  assert(openText.indexOf('listbox') >= 0, 'panel carries the listbox role');
  const openTriggers = collectRows(openTree, [], 'ctxmon-picker-trigger');
  assert.strictEqual(openTriggers[0].props['aria-expanded'], true, 'trigger expanded while open');
  const rowButtons = collectRows(openTree, [], 'ctxmon-prow');
  assert.strictEqual(rowButtons.length, 5, 'one row per session');
  assert.strictEqual(typeof rowButtons[0].props.onClick, 'function', 'row selection stays wired');
  // The root row carries the focused marker and the selected state.
  const rootText = JSON.stringify(rowButtons[0]);
  assert(rootText.indexOf('ctxmon-marker-focused') >= 0, 'focused marker missing');
  assert(rowButtons[0].props.className.indexOf('ctxmon-prow-on') >= 0, 'selected state missing');
  assert(rootText.indexOf('12 req') >= 0, 'row request count missing');
  assert(rootText.indexOf('5m ago') >= 0, 'row relative time missing');
  // The child row carries the sub-agent marker and the subagent id. The role
  // and the parent name are not restated; the nesting carries parentage.
  const childText = JSON.stringify(rowButtons[1]);
  assert(rowButtons[1].props.className.indexOf('ctxmon-prow-child') >= 0, 'child row class missing');
  assert(childText.indexOf('ctxmon-marker-child') >= 0, 'child marker missing');
  assert(childText.indexOf('sub-agent') >= 0, 'the marker pill reads sub-agent');
  assert(childText.indexOf('sub_7') >= 0, 'child subagent id missing');
  assert(childText.indexOf('reviewer') < 0, 'the role pill is gone');
  assert(childText.indexOf('of Deploy plan') < 0, 'the parent name is not restated');
  // The lineage group renders one header naming the conversation and size.
  const heads = collectNodes(openTree, [], 'ctxmon-pgroup-head');
  assert.strictEqual(heads.length, 1, 'one group header');
  const headText = JSON.stringify(heads[0]);
  assert(headText.indexOf('Legacy convo') >= 0, 'group header title missing');
  assert(headText.indexOf('2 sessions') >= 0, 'group header count missing');
  // The oldest member leads the chain without an arrow.
  const firstMember = JSON.stringify(rowButtons[2]);
  assert(rowButtons[2].props.className.indexOf('ctxmon-prow-member') >= 0, 'member row class missing');
  assert(firstMember.indexOf('cc3333') >= 0, 'member label missing');
  assert(firstMember.indexOf('\u21B3') < 0, 'the chain start carries no arrow');
  // The continuation carries the arrow and no branch pill or predecessor text.
  const secondMember = JSON.stringify(rowButtons[3]);
  assert(rowButtons[3].props.className.indexOf('ctxmon-prow-member') >= 0, 'member row class missing');
  assert(secondMember.indexOf('\u21B3') >= 0, 'chain arrow missing');
  assert(secondMember.indexOf('bb2222') >= 0, 'successor label missing');
  assert(secondMember.indexOf('ctxmon-marker-branch') < 0, 'group members need no branch pill');
  // The child of the group's newest member nests under it.
  const grandChild = JSON.stringify(rowButtons[4]);
  assert(rowButtons[4].props.className.indexOf('ctxmon-prow-child') >= 0, 'child row class missing');
  assert(grandChild.indexOf('sub_9') >= 0, 'nested child subagent id missing');
  assert(grandChild.indexOf('of Legacy convo') < 0, 'the nested child does not restate the parent');
  // Selecting a row calls the select callback with that row's id.
  for (let i = 0; i < rowButtons.length; i++) rowButtons[i].props.onClick();
  assert.deepStrictEqual(calls, [PICKER_ROOT_A, PICKER_CHILD_A, PICKER_PRE, PICKER_ROOT_B, PICKER_CHILD_B],
    'each row selects its session');
});

check('SessionPicker marks a degraded branch row', () => {
  const t = __test;
  const rows = t.sessionTree([
    {
      session_id: 'only_1', request_count: 1, last_activity: PICKER_NOW - 60,
      parent_session_id: null, children: [], lineage: ['only_1', 'ghost_x'],
    },
  ], {}, PICKER_NOW);
  assert.strictEqual(rows.length, 1, 'an absent lineage member degrades to one row');
  assert.strictEqual(rows[0].rotated, true);
  assert.strictEqual(rows[0].is_member, false);
  assert.strictEqual(rows[0].is_group_first, false);
  const tree = t.SessionPicker({
    currentLabel: null, focusedId: null, onToggle: () => {}, onSelect: () => {},
    open: true, rows: rows, selectedId: null,
  });
  const text = JSON.stringify(tree);
  assert(text.indexOf('ctxmon-marker-branch') >= 0, 'branch pill missing');
  assert(text.indexOf('from session ghost_x') < 0, 'an absent predecessor names nothing');
  assert(text.indexOf('ctxmon-pgroup-head') < 0, 'a degraded row renders no group header');
});

check('page ships the grouped session picker in the header', () => {
  host.state.focusedSessionId.set(PICKER_ROOT_A);
  host.state.focusedSessionProfile.set('default');
  globalThis.__CTXMON_QUERIES = {
    'hermes-context-monitor:health': {
      data: { capture_enabled: true, store: { requests: 2, payload_bytes: 10 } },
      error: null,
    },
    'hermes-context-monitor:sessions': { data: { sessions: pickerSessions, links: [] }, error: null },
    'hermes-context-monitor:titles:default': {
      data: { sessions: [{ id: PICKER_PRE, title: 'Legacy convo' }, { id: PICKER_ROOT_A, title: 'Deploy plan' }] },
      error: null,
    },
  };
  const tree = __test.ContextMonitorPage();
  const pickerNode = findNode(tree, 'SessionPicker');
  assert(pickerNode !== undefined, 'session picker missing from the page');
  assert.strictEqual(pickerNode.props.open, false, 'the picker starts closed');
  assert.strictEqual(pickerNode.props.rows.length, 5, 'the picker carries the hierarchy rows');
  assert.strictEqual(pickerNode.props.selectedId, PICKER_ROOT_A, 'the default selection is the last active session');
  assert.strictEqual(pickerNode.props.focusedId, PICKER_ROOT_A, 'the focused session is marked');
  const text = JSON.stringify(tree);
  assert(text.indexOf('"type":"select"') < 0, 'the flat native select must be gone');
});

check('summary band degrades to one caption line', () => {
  const empty = __test.SummaryBand({ breakdown: undefined, usage: null, turns: [], focusedLabel: null, sessionLabel: null });
  assert(JSON.stringify(empty).indexOf('no live numbers yet') >= 0, 'empty caption missing');
});

check('summary band names both sessions and shows KPIs', () => {
  const full = __test.SummaryBand({
    breakdown: { context_used: 4000, context_max: 20000, context_percent: 20, model: 'm' },
    usage: null,
    turns: [
      { approx_input_tokens: 1000 },
      { approx_input_tokens: 3400 },
    ],
    focusedLabel: 'My conversation',
    sessionLabel: 'Other session',
  });
  const text = JSON.stringify(full);
  assert(text.indexOf('focused') >= 0, 'focused cluster label missing');
  assert(text.indexOf('My conversation') >= 0, 'focused session name missing');
  assert(text.indexOf('Other session') >= 0, 'displayed session name missing');
  assert(text.indexOf('20%') >= 0, 'context percent missing');
  assert(text.indexOf('4k / 20k') >= 0, 'window missing');
  assert(text.indexOf('model') >= 0, 'the model KPI stays');
  assert(text.indexOf('"2"') >= 0, 'attempts count missing');
  assert(text.indexOf('polyline') >= 0, 'sparkline missing');
  assert(text.indexOf('growth') >= 0, 'sparkline label missing');
  assert(text.indexOf('categories') < 0, 'categories dropdown must be gone');
  // One attempt or all-null estimates draw no line.
  const single = __test.SummaryBand({
    breakdown: { context_used: 4000, context_max: 20000, context_percent: 20, model: 'm' },
    usage: null,
    turns: [{ approx_input_tokens: 1000 }],
    focusedLabel: null,
    sessionLabel: null,
  });
  assert(JSON.stringify(single).indexOf('polyline') < 0, 'single attempt must not draw a line');
  assert(JSON.stringify(single).indexOf('single attempt or no token estimates') >= 0, 'sparkline fallback missing');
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