/**
 * Context Monitor - desktop UI, wave 18.
 *
 * One page that fills the viewport: header, summary band, a grid of panels,
 * and a footer. The search overlay opens over the grid without a layout row.
 * No page scroll above 1100px: every panel scrolls inside its own bounds.
 *
 * The session picker replaces the flat native select: a grouped listbox that
 * carries conversation titles across the compaction lineage, nests subagent
 * children under their parent, and shows each session's request count and
 * relative last-activity time inline.
 *
 * The summary band carries the live context KPIs of the focused session and
 * the attempts and token growth of the displayed session. Each cluster names
 * its session. The sparkline plots approx_input_tokens across attempts.
 *
 * The attempts panel lists every captured request as two fixed rows: a status
 * dot, chronological row number, time, delta chip, status, and duration on
 * top; aux chip, tools, messages, prompt size, host estimate, and model
 * below. Statuses are the three the capture writes: pending, ok, error.
 *
 * Magnitude reads as bars. Sections and tools rows carry facts only and a
 * leading-edge ribbon in their header bar segment color. Both detail panels
 * carry a full-width header bar below the panel head. Both bars share one
 * qualitative palette: 12 hues 30 degrees apart, assigned greedily so the
 * unused color farthest from the previous pick follows each one, and every
 * step's lightness is solved so the relative luminance holds 3:1 or better
 * against both card backgrounds. Each attempt row carries an ordered token
 * bar when its breakdown carries a message sequence: one segment per message
 * in stored order, colored by role, sized by estimated tokens. The bar scales
 * against the context window while the displayed session is the focused
 * session, and falls back to the aggregated bar and self-relative widths
 * otherwise. Hovering a bar segment outlines it and names it after a 1 s
 * delay. Role chips tint by role. Selection draws an accent border plus the
 * hover fill.
 *
 * Styling is self-contained. The desktop app builds Tailwind at build time
 * from its own sources, so plugin-only utility classes never compile. The
 * page renders its own <style> block (PLUGIN_CSS) with plain CSS scoped
 * under .ctxmon and reads the app's theme variables, which flip with dark
 * mode. Semantic tokens carry hex fallbacks for older hosts.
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
const TOOLTIP_DELAY_MS = 1000;
// Panel header bar palettes. Wave 17 drops panel hue ownership: sections no
// longer keep the cyan family and tools no longer keep the orange wheel,
// because adjacent distinctness matters more than panel identity. Both bars
// share one qualitative palette. The 12 hues sit 30 degrees apart from the
// offset at fixed saturation. Each hue carries a luminance target cycled over
// five levels inside the band that holds 3:1 or better against both card
// backgrounds (#ffffff and #1d1f26). The (i * 7) % 5 cycle is coprime with
// the greedy hue steps, so adjacent picks never share a luminance level.
// Counts above 12 double the pool: every hue gains a second variant whose
// luminance shifts by 0.07 to the other side of the band centre, so a
// repeated hue keeps a visible gap. The greedy assignment starts at candidate
// 0 and always takes the unused candidate farthest from the previous pick in
// RGB distance, so adjacent segments sit as far apart as the palette allows.
// Measured 2026-12-16 across counts 1 to 36: the closest adjacent pair keeps
// 161 RGB distance and CIE dE76 78, and every step keeps 3.33:1 on light and
// 3.35:1 on dark. Deterministic: the same count produces the same colors.
const BAR_PALETTE = {
  hueOffset: 25,
  hueStep: 30,
  sat: 70,
  lumTargets: [0.165, 0.265, 0.195, 0.235, 0.175],
  variantShift: 0.07,
  variantSplit: 0.2,
};

let CTX = null;

/**
 * The page's own stylesheet. Scoped under .ctxmon so nothing leaks into the
 * app. Colors read the app's theme variables, which flip with dark mode.
 * Semantic tokens carry hex fallbacks. Sizes are fixed here because
 * plugin-only Tailwind utilities never compile.
 */
const PLUGIN_CSS = `
.ctxmon { position: relative; height: 100%; min-height: 0; display: flex; flex-direction: column; gap: 8px; overflow: hidden; padding: 12px 16px; color: var(--ui-text-primary); font-size: 0.8125rem; min-width: 0; font-variant-numeric: tabular-nums; }
.ctxmon-header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex: none; }
.ctxmon-title { font-size: 0.8125rem; font-weight: 600; letter-spacing: -0.01em; }
.ctxmon-picker { position: relative; flex: none; min-width: 0; }
.ctxmon-picker-trigger { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dt-border); background: var(--ui-bg-card); color: var(--ui-text-primary); border-radius: 6px; padding: 4px 8px; font-size: 0.75rem; max-width: 22rem; cursor: pointer; color-scheme: light; }
.ctxmon-picker-trigger:hover { background: var(--chrome-action-hover); }
.ctxmon-picker-trigger-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ctxmon-picker-trigger-count { flex: none; color: var(--ui-text-tertiary); font-size: 0.6875rem; }
.ctxmon-picker-panel { position: absolute; top: calc(100% + 4px); left: 0; z-index: 25; display: flex; flex-direction: column; gap: 2px; min-width: 340px; max-width: 520px; max-height: 440px; overflow-y: auto; border: 1px solid var(--dt-border); border-radius: 8px; background: var(--ui-bg-elevated, var(--ui-bg-card)); padding: 4px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25); color-scheme: light; }
.ctxmon-prow { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 4px 8px; border: 1px solid transparent; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 0.75rem; text-align: left; cursor: pointer; min-width: 0; }
.ctxmon-prow-member { background: color-mix(in srgb, var(--ui-purple, #9e94d5) 7%, transparent); }
.ctxmon-prow-child { background: color-mix(in srgb, var(--ui-blue, #0053fd) 8%, transparent); }
.ctxmon-prow:hover { background: var(--chrome-action-hover); }
.ctxmon-prow-on { background: var(--chrome-action-hover); border-color: var(--ui-accent); }
.ctxmon-pgroup-head { display: flex; align-items: baseline; gap: 6px; min-width: 0; padding: 6px 8px 2px; font-size: 0.625rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ui-text-tertiary); }
.ctxmon-pgroup-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ctxmon-pgroup-count { flex: none; }
.ctxmon-marker-child { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-blue, #0053fd) 16%, transparent); }
.ctxmon-marker-branch { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-purple, #9e94d5) 18%, transparent); }
.ctxmon-marker-focused { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-green, #1f8a65) 18%, transparent); }
.dark .ctxmon-picker-trigger, .dark .ctxmon-picker-panel, .dark .ctxmon-input { color-scheme: dark; }
.ctxmon-link { border: 0; background: none; color: var(--ui-accent); font-size: 0.75rem; cursor: pointer; padding: 0; }
.ctxmon-link:hover { text-decoration: underline; }
.ctxmon-link-danger { color: var(--ui-red, #cf2d56); }
.ctxmon-btn { border: 1px solid var(--dt-border); background: none; color: var(--ui-text-primary); border-radius: 6px; padding: 4px 10px; font-size: 0.75rem; cursor: pointer; }
.ctxmon-btn:hover { background: var(--chrome-action-hover); }
.ctxmon-copy-btn { flex: none; border: 1px solid var(--dt-border); background: none; color: var(--ui-text-secondary); border-radius: 6px; padding: 2px 8px; font-size: 0.6875rem; cursor: pointer; }
.ctxmon-copy-btn:hover { background: var(--chrome-action-hover); }
.ctxmon-icon-btn { display: inline-flex; align-items: center; border: 1px solid var(--dt-border); background: none; color: var(--ui-text-secondary); border-radius: 6px; padding: 4px 6px; cursor: pointer; }
.ctxmon-icon-btn:hover { background: var(--chrome-action-hover); }
.ctxmon-muted { color: var(--ui-text-tertiary); font-size: 0.6875rem; }
.ctxmon-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ctxmon-nowrap { white-space: nowrap; flex: none; }
.ctxmon-spacer { flex: 1; min-width: 0; }
.ctxmon-summary { flex: none; display: flex; align-items: stretch; gap: 24px; flex-wrap: wrap; border: 1px solid var(--dt-border); border-radius: 8px; background: var(--ui-bg-card); padding: 10px 14px; }
.ctxmon-cluster { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ctxmon-cluster-label { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.625rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--ui-text-tertiary); }
.ctxmon-cluster-row { display: flex; align-items: baseline; gap: 16px; flex-wrap: wrap; }
.ctxmon-kpi { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.ctxmon-kpi-label { font-size: 0.625rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--ui-text-tertiary); }
.ctxmon-kpi-value { font-size: 1.375rem; font-weight: 650; line-height: 1.2; }
.ctxmon-kpi-sub { font-size: 0.6875rem; color: var(--ui-text-secondary); }
.ctxmon-spark { flex: 1; min-width: 140px; display: flex; flex-direction: column; gap: 2px; }
.ctxmon-spark svg { width: 100%; height: 36px; display: block; }
.ctxmon-note { flex: none; border: 1px solid var(--dt-border); border-radius: 8px; padding: 8px 10px; }
.ctxmon-grid { flex: 1; min-height: 0; min-width: 0; display: grid; gap: 8px; grid-template-columns: minmax(300px, 1.05fr) minmax(0, 1fr) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 0.62fr); grid-template-areas: "attempts sections tools" "attempts messages messages" "attempts compactions raw"; }
.ctxmon-area-attempts { grid-area: attempts; }
.ctxmon-area-sections { grid-area: sections; }
.ctxmon-area-tools { grid-area: tools; }
.ctxmon-area-messages { grid-area: messages; }
.ctxmon-area-compactions { grid-area: compactions; }
.ctxmon-area-raw { grid-area: raw; }
.ctxmon-panel { display: flex; flex-direction: column; min-height: 0; min-width: 0; border: 1px solid var(--dt-border); border-radius: 8px; background: var(--ui-bg-card); overflow: hidden; }
.ctxmon-panel-head { display: flex; align-items: center; gap: 6px; padding: 6px 10px; border-bottom: 1px solid var(--dt-border); flex: none; }
.ctxmon-panel-title { font-size: 0.8125rem; font-weight: 600; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ctxmon-panel-meta { font-size: 0.6875rem; color: var(--ui-text-tertiary); flex: none; }
.ctxmon-panel-body { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 6px; }
.ctxmon-stack { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ctxmon-session-line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ctxmon-rowlist { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ctxmon-item { min-width: 0; }
.ctxmon-row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 8px; border: 0; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 0.75rem; text-align: left; cursor: pointer; min-width: 0; }
.ctxmon-row:hover { background: var(--chrome-action-hover); }
.ctxmon-ribbon { flex: none; width: 4px; align-self: stretch; border-radius: 2px; }
.ctxmon-row-on { background: var(--chrome-action-hover); }
.ctxmon-crow { display: flex; flex-direction: column; gap: 3px; width: 100%; padding: 4px 8px; border-radius: 6px; min-width: 0; font-size: 0.75rem; }
.ctxmon-crow-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ctxmon-clinks { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 12px; min-width: 0; font-size: 0.6875rem; }
.ctxmon-cdetail { border-top: 1px solid var(--dt-border); display: flex; flex-direction: column; gap: 6px; padding-top: 6px; }
.ctxmon-cdetail-label { font-size: 0.625rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--ui-text-tertiary); }
.ctxmon-cdetail-summary { max-height: 220px; overflow-y: auto; }
.ctxmon-cdiff { display: flex; flex-direction: column; gap: 4px; align-items: flex-start; }
.ctxmon-cdiff-list { display: flex; flex-direction: column; gap: 2px; width: 100%; max-height: 200px; overflow-y: auto; }
.ctxmon-cdiff-row { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; font-size: 0.6875rem; }
.ctxmon-marker { flex: none; font-size: 0.625rem; padding: 1px 6px; border-radius: 4px; color: var(--ui-text-primary); background: var(--ui-bg-tertiary); }
.ctxmon-marker-summary { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-cyan, #4c7f8c) 18%, transparent); }
.ctxmon-marker-restated { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-blue, #0053fd) 14%, transparent); }
.ctxmon-arow { display: flex; flex-direction: column; gap: 2px; width: 100%; padding: 5px 8px; border: 0; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 0.75rem; text-align: left; cursor: pointer; min-width: 0; }
.ctxmon-arow:hover { background: var(--chrome-action-hover); }
.ctxmon-arow-on { background: var(--chrome-action-hover); box-shadow: inset 2px 0 0 var(--ui-accent); }
.ctxmon-arow-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ctxmon-arow-sub { display: flex; flex-wrap: wrap; gap: 2px 10px; min-width: 0; padding-left: 15px; color: var(--ui-text-tertiary); font-size: 0.6875rem; }
.ctxmon-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.ctxmon-dot-ok { background: var(--ui-green, #1f8a65); }
.ctxmon-dot-error { background: var(--ui-red, #cf2d56); }
.ctxmon-dot-pending { background: var(--ui-status-warning, #b45309); }
.ctxmon-delta { flex: none; font-size: 0.6875rem; padding: 0 6px; border-radius: 4px; background: var(--ui-bg-tertiary); color: var(--ui-text-secondary); }
.ctxmon-saved { color: var(--ui-green, #1f8a65); }
.ctxmon-num { min-width: 2.25rem; flex: none; color: var(--ui-text-secondary); font-size: 0.75rem; }
.ctxmon-time { flex: none; color: var(--ui-text-secondary); font-size: 0.75rem; }
.ctxmon-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ctxmon-usagebar { position: relative; display: block; width: 100%; flex: none; }
.ctxmon-headerbar { position: relative; display: block; width: 100%; flex: none; }
.ctxmon-headerbar .ctxmon-segtrack { height: 8px; }
.ctxmon-segtrack { display: flex; width: 100%; height: 6px; border-radius: 3px; overflow: hidden; background: var(--ui-bg-tertiary); }
.ctxmon-seg { display: block; height: 100%; }
.ctxmon-seg-on { outline: 2px solid var(--ui-accent); outline-offset: -2px; }
.ctxmon-segtip { position: absolute; top: calc(100% + 4px); transform: translateX(-50%); border: 1px solid var(--dt-border); border-radius: 4px; background: var(--ui-bg-elevated, var(--ui-bg-card)); color: var(--ui-text-primary); font-size: 0.6875rem; padding: 2px 6px; white-space: nowrap; pointer-events: none; z-index: 30; }
.ctxmon-role { flex: none; font-size: 0.6875rem; padding: 1px 6px; border-radius: 4px; color: var(--ui-text-primary); background: var(--ui-bg-tertiary); }
.ctxmon-role-user { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-blue, #0053fd) 14%, transparent); }
.ctxmon-role-assistant { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-purple, #9e94d5) 14%, transparent); }
.ctxmon-role-tool { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-orange, #db704b) 14%, transparent); }
.ctxmon-role-system { background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-cyan, #4c7f8c) 14%, transparent); }
.ctxmon-aux { flex: none; font-size: 0.6875rem; padding: 1px 6px; border-radius: 4px; color: var(--ui-text-secondary); background: var(--ui-bg-tertiary); }
.ctxmon-aux-compression { color: var(--ui-text-primary); background: var(--ui-bg-tertiary); background: color-mix(in srgb, var(--ui-purple, #9e94d5) 24%, transparent); }
.ctxmon-pre { white-space: pre-wrap; word-break: break-word; background: var(--ui-bg-tertiary); border-radius: 6px; padding: 8px; font-size: 0.75rem; margin: 2px 0 4px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.ctxmon-overlay { position: absolute; top: 44px; right: 16px; width: 420px; max-width: calc(100% - 32px); z-index: 20; display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--dt-border); border-radius: 8px; background: var(--ui-bg-elevated, var(--ui-bg-card)); padding: 8px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25); }
.ctxmon-search-form { display: flex; align-items: center; gap: 6px; }
.ctxmon-input { border: 1px solid var(--dt-border); background: var(--ui-bg-card); color: var(--ui-text-primary); border-radius: 6px; padding: 4px 8px; font-size: 0.8125rem; flex: 1; min-width: 0; }
.ctxmon-results { max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.ctxmon-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex: none; }
.ctxmon-chip { display: inline-flex; align-items: center; gap: 4px; border: 0; background: none; color: var(--ui-text-secondary); font-size: 0.6875rem; padding: 1px 6px; border-radius: 4px; cursor: pointer; }
.ctxmon-chip:hover { background: var(--chrome-action-hover); }
.ctxmon button:focus-visible, .ctxmon input:focus-visible, .ctxmon select:focus-visible { outline: 2px solid var(--ui-accent); outline-offset: 1px; }
@media (max-width: 1100px) {
  .ctxmon { overflow-y: auto; }
  .ctxmon-grid { grid-template-columns: minmax(0, 1fr); grid-template-rows: none; grid-template-areas: "attempts" "sections" "tools" "messages" "compactions" "raw"; }
  .ctxmon-grid > .ctxmon-panel { height: 320px; }
  .ctxmon-overlay { position: static; width: auto; max-width: none; box-shadow: none; }
}
`;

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

/** Non-negative integer read from a breakdown field. Missing or non-finite
 *  values count as zero so a partial breakdown never throws. */
function bdNum(value) {
  return typeof value === "number" && isFinite(value) && value > 0 ? value : 0;
}

/** Stacked usage bar segments from a turn breakdown: the fallback path for
 *  rows stored before the ordered sequence key existed. Segment order and
 *  colors are frozen. Memory folds into the prompt segment for color, so the
 *  prompt segment carries the whole system prompt. Widths are estTokens
 *  shares of the row total. Null when the breakdown is null or carries no
 *  tokens, so the row degrades to totals and draws no bar. */
function usageSegments(breakdown) {
  if (!breakdown || typeof breakdown !== "object") return null;
  const systemChars = bdNum(breakdown.system_chars);
  const memoryChars = bdNum(breakdown.memory_chars);
  const promptOther = bdNum(breakdown.prompt_other_chars);
  const promptChars = systemChars > 0 ? systemChars : promptOther + memoryChars;
  const defs = [
    { key: "prompt", label: "prompt", chars: promptChars, color: "var(--ui-cyan, #4c7f8c)" },
    { key: "tools", label: "tools", chars: bdNum(breakdown.tools_chars), color: "var(--ui-orange, #db704b)" },
    { key: "user", label: "user", chars: bdNum(breakdown.user_chars), color: "var(--ui-blue, #0053fd)" },
    { key: "assistant", label: "assistant", chars: bdNum(breakdown.assistant_chars), color: "var(--ui-purple, #9e94d5)" },
    { key: "tool results", label: "tool results", chars: bdNum(breakdown.tool_chars), color: "var(--ui-orange, #db704b)" },
    { key: "other", label: "other", chars: bdNum(breakdown.other_chars), color: "var(--ui-text-tertiary, #7c7c88)" },
  ];
  let totalTokens = 0;
  const segments = [];
  for (let i = 0; i < defs.length; i++) {
    const tokens = estTokens(defs[i].chars);
    totalTokens += tokens;
    segments.push({
      key: defs[i].key, label: defs[i].label, chars: defs[i].chars,
      tokens: tokens, color: defs[i].color, percent: 0,
    });
  }
  if (totalTokens <= 0) return null;
  for (let i = 0; i < segments.length; i++) {
    segments[i].percent = (segments[i].tokens / totalTokens) * 100;
  }
  return segments;
}

/** Frozen role colors for the ordered request bar: the existing role chip and
 *  usage colors. Unknown roles take the tertiary neutral. */
const ROLE_BAR_COLORS = {
  system: "var(--ui-cyan, #4c7f8c)",
  user: "var(--ui-blue, #0053fd)",
  assistant: "var(--ui-purple, #9e94d5)",
  tool: "var(--ui-orange, #db704b)",
};
const ROLE_BAR_OTHER = "var(--ui-text-tertiary, #7c7c88)";

/** Ordered message segments from a turn breakdown sequence. One segment per
 *  message in stored order, colored by role, sized by the estTokens of the
 *  message chars. Tool schemas are not segments: the tools panel covers them.
 *  Null when the sequence is absent, empty, or carries no tokens, so the
 *  caller falls back to the aggregated bar. Malformed entries are skipped and
 *  never crash the bar. */
function sequenceSegments(breakdown) {
  if (!breakdown || typeof breakdown !== "object") return null;
  const sequence = breakdown.sequence;
  if (!Array.isArray(sequence) || sequence.length === 0) return null;
  const segments = [];
  let totalTokens = 0;
  for (let i = 0; i < sequence.length; i++) {
    const entry = sequence[i];
    if (!entry || typeof entry !== "object") continue;
    const role = typeof entry.role === "string" && entry.role ? entry.role : "other";
    const chars = bdNum(entry.chars);
    const tokens = estTokens(chars);
    totalTokens += tokens;
    segments.push({
      key: role + ":" + i,
      label: role + " · ~" + compact(tokens) + " tok",
      chars: chars,
      tokens: tokens,
      color: ROLE_BAR_COLORS[role] || ROLE_BAR_OTHER,
      percent: 0,
    });
  }
  if (segments.length === 0 || totalTokens <= 0) return null;
  for (let i = 0; i < segments.length; i++) {
    segments[i].percent = (segments[i].tokens / totalTokens) * 100;
  }
  return segments;
}

/** Window-relative widths for the ordered bar. The track represents the
 *  context window: each segment takes its estTokens share of context_max and
 *  the unfilled remainder of the track is the free context. The fill clamps
 *  at 100 by scaling every segment down proportionally when the messages
 *  overflow the window. Returns the segments unchanged when context_max is
 *  missing or zero, so the bar stays self-relative. */
function windowSegments(segments, contextMax) {
  if (typeof contextMax !== "number" || !isFinite(contextMax) || contextMax <= 0) {
    return segments;
  }
  let totalTokens = 0;
  for (let i = 0; i < segments.length; i++) totalTokens += segments[i].tokens;
  const factor = totalTokens > contextMax ? contextMax / totalTokens : 1;
  const out = [];
  for (let i = 0; i < segments.length; i++) {
    out.push({
      key: segments[i].key,
      label: segments[i].label,
      chars: segments[i].chars,
      tokens: segments[i].tokens,
      color: segments[i].color,
      percent: (segments[i].tokens * factor / contextMax) * 100,
    });
  }
  return out;
}

function fmtAt(epochSeconds) {
  if (typeof epochSeconds !== "number" || !isFinite(epochSeconds)) return "";
  try {
    return new Date(epochSeconds * 1000).toLocaleString();
  } catch (error) {
    return "";
  }
}

function fmtTime(epochSeconds) {
  if (typeof epochSeconds !== "number" || !isFinite(epochSeconds)) return "";
  try {
    return new Date(epochSeconds * 1000).toLocaleTimeString([], {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch (error) {
    return "";
  }
}

/** Compact stamp for the compactions row: day, month, and clock, no year
 *  and no seconds. Retention is days, so the year never adds information,
 *  and the row needs the width for the compaction reason. */
function fmtStamp(epochSeconds) {
  if (typeof epochSeconds !== "number" || !isFinite(epochSeconds)) return "";
  try {
    const d = new Date(epochSeconds * 1000);
    return d.toLocaleDateString([], { month: "numeric", day: "numeric" }) + " " +
      d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch (error) {
    return "";
  }
}

function fmtDuration(ms) {
  if (typeof ms !== "number" || !isFinite(ms)) return "";
  if (ms < 1000) return Math.round(ms) + "ms";
  return (ms / 1000).toFixed(1) + "s";
}

/** Relative last-activity label: "just now", "5m ago", "2h ago", "3d ago".
 *  nowEpoch overrides the clock for deterministic tests. Empty for a missing
 *  or non-finite timestamp, and a future stamp clamps to now. */
function relTime(epochSeconds, nowEpoch) {
  if (typeof epochSeconds !== "number" || !isFinite(epochSeconds)) return "";
  const now = typeof nowEpoch === "number" && isFinite(nowEpoch)
    ? nowEpoch : Math.floor(Date.now() / 1000);
  let delta = now - epochSeconds;
  if (!isFinite(delta) || delta < 0) delta = 0;
  if (delta < 60) return "just now";
  if (delta < 3600) return Math.floor(delta / 60) + "m ago";
  if (delta < 86400) return Math.floor(delta / 3600) + "h ago";
  return Math.floor(delta / 86400) + "d ago";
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

/** The delta chip text. compact() prints unsigned numbers, so the code
 *  prepends the plus. Null on either side suppresses the chip. */
function deltaLabel(prev, cur) {
  if (typeof prev !== "number" || !isFinite(prev)) return null;
  if (typeof cur !== "number" || !isFinite(cur)) return null;
  const delta = cur - prev;
  if (delta > 0) return "+" + compact(delta);
  return compact(delta);
}

/** Sparkline geometry for one attempt series. Null when fewer than two
 *  finite points, so a single attempt or an all-null series draws nothing.
 *  A null approx_input_tokens skips that attempt's point. */
function sparkData(values) {
  const nums = [];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (typeof value === "number" && isFinite(value)) nums.push(value);
  }
  if (nums.length < 2) return null;
  let min = nums[0];
  let max = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] < min) min = nums[i];
    if (nums[i] > max) max = nums[i];
  }
  const span = max - min || 1;
  const parts = [];
  let lastX = 0;
  let lastY = 0;
  for (let i = 0; i < nums.length; i++) {
    const x = (i / (nums.length - 1)) * 100;
    const y = 27 - ((nums[i] - min) / span) * 24;
    parts.push(x.toFixed(1) + "," + y.toFixed(1));
    lastX = x;
    lastY = y;
  }
  return { points: parts.join(" "), cx: lastX.toFixed(1), cy: lastY.toFixed(1) };
}

/** Status dot class. The capture writes pending, ok, and error only. */
function statusDotClass(status) {
  if (status === "ok") return "ctxmon-dot-ok";
  if (status === "error") return "ctxmon-dot-error";
  return "ctxmon-dot-pending";
}

/** Role chip class. Unknown roles keep the neutral tint. */
function roleClass(role) {
  if (role === "user" || role === "assistant" || role === "tool" || role === "system") {
    return role;
  }
  return "other";
}

/** Aux chip class. A compression request is a compaction instruction, so it
 *  gets its own class and tint. Other aux tasks keep the neutral chip. */
function auxChipClass(auxTask) {
  if (auxTask === "compression") return "ctxmon-aux ctxmon-aux-compression";
  return "ctxmon-aux";
}

/** Client-computed schema size. Captured tools carry name, description, and
 *  parameters only, so size is measured here, not stored. */
function toolSizeBytes(tool) {
  try {
    return JSON.stringify(tool).length;
  } catch (error) {
    return 0;
  }
}

function sortedTools(tools) {
  const rows = [];
  for (let i = 0; i < tools.length; i++) {
    rows.push({ tool: tools[i], size: toolSizeBytes(tools[i]) });
  }
  rows.sort(function (a, b) { return b.size - a.size; });
  return rows;
}

/** Share percent for a bar, floored at 4 so a thin slice stays visible. */
function sharePercent(value, total) {
  if (!total || total <= 0) return 0;
  return Math.max(4, Math.round((value / total) * 100));
}

/** Raw share percent for a stacked bar: no floor, so the segments of one bar
 *  tile exactly 100. Zero when the total is missing. */
function rawSharePercent(value, total) {
  if (!total || total <= 0) return 0;
  return (value / total) * 100;
}

/** Convert one HSL color to float sRGB channels in 0..1. Feeds hslToHex and
 *  the tools wheel luminance solve. */
function hslToRgb(h, s, l) {
  const sat = s / 100;
  const lig = l / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) { r = c; g = x; }
  else if (hp < 2) { r = x; g = c; }
  else if (hp < 3) { g = c; b = x; }
  else if (hp < 4) { g = x; b = c; }
  else if (hp < 5) { r = x; b = c; }
  else { r = c; b = x; }
  const m = lig - c / 2;
  return [r + m, g + m, b + m];
}

/** Convert one HSL color to hex, standard sRGB conversion. Feeds the header
 *  bar palettes. */
function hslToHex(h, s, l) {
  const rgb = hslToRgb(h, s, l);
  function channel(value) {
    const hex = Math.round(value * 255).toString(16);
    return hex.length === 1 ? "0" + hex : hex;
  }
  return "#" + channel(rgb[0]) + channel(rgb[1]) + channel(rgb[2]);
}

/** Parse a "#rrggbb" hex into 0..255 integer channels. Feeds the palette
 *  greedy assignment distance. */
function hexToRgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/** WCAG sRGB linear channel value for the relative luminance. */
function srgbLinear(value) {
  return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of one float sRGB triple. */
function rgbLuminance(rgb) {
  return 0.2126 * srgbLinear(rgb[0]) + 0.7152 * srgbLinear(rgb[1]) + 0.0722 * srgbLinear(rgb[2]);
}

/** Lightness in 0..100 that lands the HSL color on the target relative
 *  luminance. Luminance rises monotonically with lightness at fixed hue and
 *  saturation, so bisection converges. Deterministic: same inputs, same
 *  lightness. */
function solveLightness(h, s, targetLuminance) {
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (rgbLuminance(hslToRgb(h, s, mid)) < targetLuminance) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The second variant luminance for a repeated hue: shift to the other side
 *  of the band centre so two variants of one hue never collapse into one
 *  color. The shifted target stays inside the measured contrast band. */
function variantLuminance(lum, palette) {
  return lum <= palette.variantSplit ? lum + palette.variantShift : lum - palette.variantShift;
}

/** Candidate colors for one header bar: the 12 palette hues, plus a shifted
 *  luminance variant per hue when the count exceeds the 12 hues. */
function barCandidates(palette, count) {
  const cands = [];
  for (let i = 0; i < 12; i++) {
    const hue = (palette.hueOffset + palette.hueStep * i) % 360;
    const lum = palette.lumTargets[(i * 7) % palette.lumTargets.length];
    cands.push({ hue: hue, lum: lum });
    if (count > 12) cands.push({ hue: hue, lum: variantLuminance(lum, palette) });
  }
  return cands;
}

/** The resolved hex of one candidate: the lightness solve lands the hue on
 *  its luminance target inside the contrast band. */
function candidateHex(cand, palette) {
  return hslToHex(cand.hue, palette.sat, solveLightness(cand.hue, palette.sat, cand.lum));
}

/** RGB distance between two hex colors on the 0..255 scale. */
function rgbDistance(hexA, hexB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/** The header bar palette for one panel: one color string per segment. The
 *  greedy assignment walks the candidate pool from candidate 0 and always
 *  takes the unused candidate farthest from the previous pick in RGB
 *  distance, so adjacent segments are maximally distinct. Counts above the
 *  pool size cycle the assignment. Every step follows the var-with-fallback
 *  pattern with a hex fallback, so the host can override step tokens.
 *  Deterministic: the same count produces the same colors. */
function barColors(kind, palette, count) {
  if (count <= 0) return [];
  const cands = barCandidates(palette, count);
  const used = [];
  for (let i = 0; i < cands.length; i++) used.push(false);
  const order = [0];
  used[0] = true;
  let cur = 0;
  for (let n = 1; n < Math.min(count, cands.length); n++) {
    const curHex = candidateHex(cands[cur], palette);
    let best = -1;
    let bestDist = -1;
    for (let j = 0; j < cands.length; j++) {
      if (used[j]) continue;
      const dist = rgbDistance(curHex, candidateHex(cands[j], palette));
      if (dist > bestDist) {
        bestDist = dist;
        best = j;
      }
    }
    used[best] = true;
    order.push(best);
    cur = best;
  }
  const colors = [];
  for (let i = 0; i < count; i++) {
    const cand = cands[order[i % order.length]];
    colors.push("var(--ctxmon-" + kind + "-" + i + ", " + candidateHex(cand, palette) + ")");
  }
  return colors;
}

/** The facts one attempt sub row shows. The panel title names the surface,
 *  so the rows carry numbers only. */
function attemptFacts(turn) {
  const facts = [];
  if (typeof turn.tool_count === "number") {
    facts.push(turn.tool_count + (turn.tool_count === 1 ? " tool" : " tools"));
  }
  if (typeof turn.message_count === "number") {
    facts.push(turn.message_count + (turn.message_count === 1 ? " message" : " messages"));
  }
  if (typeof turn.request_char_count === "number") {
    facts.push("~" + compact(turn.request_char_count) + " chars prompt (~" +
      compact(estTokens(turn.request_char_count)) + " tok est.)");
  }
  if (typeof turn.approx_input_tokens === "number") {
    facts.push("host ~" + compact(turn.approx_input_tokens) + " tok");
  }
  if (turn.model) facts.push(turn.model);
  return facts;
}

// -- clipboard -----------------------------------------------------------------

/** Fallback copy through a temporary textarea and execCommand. Returns a
 *  boolean. execCommand is deprecated, but it serves old hosts that lack the
 *  async clipboard API. */
function legacyCopy(text) {
  if (typeof document === "undefined" || !document.body) return false;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return Boolean(ok);
  } catch (error) {
    return false;
  }
}

/** Copy text to the clipboard. navigator.clipboard.writeText runs first; a
 *  temporary textarea with execCommand is the fallback. Resolves true on
 *  success, false on failure. ES2019 safe: no optional chaining. */
function copyText(text) {
  if (typeof navigator !== "undefined" && navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function") {
    let result;
    try {
      result = navigator.clipboard.writeText(text);
    } catch (error) {
      return Promise.resolve(legacyCopy(text));
    }
    return Promise.resolve(result).then(
      () => true,
      () => legacyCopy(text)
    );
  }
  return Promise.resolve(legacyCopy(text));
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

/** Display title for one session across its compaction lineage. The host
 *  title for the session itself wins. Otherwise the first title found by
 *  scanning the lineage oldest first. Null when no member is titled, so every
 *  member of a compaction group shows the same conversation title. */
function groupTitle(lineage, titles, selfId) {
  if (selfId) {
    const own = titleFor(titles, selfId);
    if (own) return own;
  }
  const ids = Array.isArray(lineage) ? lineage : [];
  for (let i = 0; i < ids.length; i++) {
    const title = titleFor(titles, ids[i]);
    if (title) return title;
  }
  return null;
}

/** Rotation facts for one session. A session is rotated when its lineage has
 *  more than one member or its predecessor differs from itself. The
 *  predecessor is the lineage member immediately before the session, and its
 *  last id segment names what the session continued from. */
function rotationInfo(session) {
  const selfId = session && session.session_id ? session.session_id : null;
  const lineage = session && Array.isArray(session.lineage) && session.lineage.length
    ? session.lineage : [selfId];
  const idx = selfId !== null ? lineage.indexOf(selfId) : -1;
  const predecessorId = idx > 0 ? lineage[idx - 1] : null;
  const rotated = lineage.length > 1 || (predecessorId !== null && predecessorId !== selfId);
  return {
    rotated: rotated,
    predecessorId: predecessorId,
    predecessorLabel: predecessorId ? (lastSegment(predecessorId) || predecessorId) : null,
  };
}

function activityOf(session) {
  return session && typeof session.last_activity === "number" && isFinite(session.last_activity)
    ? session.last_activity : 0;
}

/** One picker row for a session: the resolved label, request count, relative
 *  time, and the child, rotation, and lineage-group facts the picker renders.
 *  A row inside a lineage group carries the group fields and shows its id
 *  segment as the label, because the group header states the title. */
function buildPickerRow(entry, titles, nowEpoch, depth, byId, group) {
  const lineage = Array.isArray(entry.lineage) && entry.lineage.length ? entry.lineage : [entry.session_id];
  const title = groupTitle(lineage, titles, entry.session_id);
  const isMember = Boolean(group);
  const label = isMember
    ? (lastSegment(entry.session_id) || entry.session_id)
    : (title || (lastSegment(entry.session_id) || entry.session_id));
  const parentId = entry.parent_session_id || null;
  let parentLabel = null;
  if (parentId) {
    const parent = byId[parentId];
    if (parent) {
      const parentLineage = Array.isArray(parent.lineage) && parent.lineage.length ? parent.lineage : [parentId];
      parentLabel = groupTitle(parentLineage, titles, parentId) || (lastSegment(parentId) || parentId);
    } else {
      parentLabel = lastSegment(parentId) || parentId;
    }
  }
  const rotation = rotationInfo(entry);
  return {
    session_id: entry.session_id,
    label: label,
    title: title,
    request_count: typeof entry.request_count === "number" && isFinite(entry.request_count) ? entry.request_count : 0,
    last_activity: entry.last_activity,
    rel_time: relTime(entry.last_activity, nowEpoch),
    depth: depth,
    is_child: Boolean(parentId),
    child_subagent_id: entry.child_subagent_id || null,
    child_role: entry.child_role || null,
    parent_session_id: parentId,
    parent_label: parentLabel,
    rotated: rotation.rotated,
    predecessor_label: rotation.predecessorLabel,
    group_id: group ? group.id : null,
    group_label: group ? group.label : null,
    group_size: group ? group.size : 0,
    is_group_first: group ? Boolean(group.first) : false,
    is_member: isMember,
  };
}

/** Ordered picker rows with visible hierarchy. Roots sort by last activity
 *  descending. A root whose compaction lineage names two or more present
 *  roots becomes a group: the members chain oldest first under one header,
 *  and the group ranks by its newest member's activity. Subagent children
 *  nest directly beneath the row they belong to. Rows with an empty
 *  session_id are skipped. Missing keys degrade defensively: absent lineage
 *  means [session_id], and a lineage naming an absent member degrades to a
 *  standalone row, so an older backend never crashes the picker. nowEpoch
 *  overrides the clock for tests. */
function sessionTree(sessions, titles, nowEpoch) {
  const list = Array.isArray(sessions) ? sessions : [];
  const byId = {};
  const ids = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry.session_id !== "string" || entry.session_id === "") continue;
    if (byId[entry.session_id]) continue;
    byId[entry.session_id] = entry;
    ids.push(entry.session_id);
  }
  const childIdsOf = {};
  const rootIds = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const parentId = byId[id].parent_session_id || null;
    if (parentId && parentId !== id && byId[parentId]) {
      if (!childIdsOf[parentId]) childIdsOf[parentId] = [];
      childIdsOf[parentId].push(id);
    } else {
      rootIds.push(id);
    }
  }
  const byActivity = function (a, b) { return activityOf(byId[b]) - activityOf(byId[a]); };
  const isRoot = function (id) {
    const parentId = byId[id].parent_session_id || null;
    return !(parentId && parentId !== id && byId[parentId]);
  };
  // Lineage groups among roots. The first root of a component claims every
  // present root of that lineage; a lineage naming fewer than two present
  // roots degrades to a standalone row.
  const claimed = {};
  const groups = {};
  const entries = [];
  for (let i = 0; i < rootIds.length; i++) {
    const id = rootIds[i];
    if (claimed[id]) continue;
    const entry = byId[id];
    const lineage = Array.isArray(entry.lineage) && entry.lineage.length ? entry.lineage : [id];
    const members = [];
    if (lineage.length > 1) {
      const seenMid = {};
      for (let j = 0; j < lineage.length; j++) {
        const mid = lineage[j];
        if (typeof mid !== "string" || mid === "" || seenMid[mid]) continue;
        if (!byId[mid] || !isRoot(mid) || claimed[mid]) continue;
        seenMid[mid] = true;
        members.push(mid);
      }
    }
    if (members.indexOf(id) !== -1 && members.length > 1) {
      const key = lineage.join("|");
      for (let m = 0; m < members.length; m++) claimed[members[m]] = true;
      if (!groups[key]) {
        let activity = 0;
        for (let m = 0; m < members.length; m++) {
          activity = Math.max(activity, activityOf(byId[members[m]]));
        }
        const newest = members[members.length - 1];
        groups[key] = {
          id: key,
          members: members,
          activity: activity,
          label: groupTitle(lineage, titles, newest) || (lastSegment(members[0]) || members[0]),
          size: members.length,
        };
        entries.push({ kind: "group", key: key });
        continue;
      }
    }
    claimed[id] = true;
    entries.push({ kind: "single", id: id });
  }
  entries.sort(function (a, b) {
    const av = a.kind === "group" ? groups[a.key].activity : activityOf(byId[a.id]);
    const bv = b.kind === "group" ? groups[b.key].activity : activityOf(byId[b.id]);
    return bv - av;
  });
  const rows = [];
  const seen = {};
  function emitChildren(parentId, depth) {
    const kids = childIdsOf[parentId] || [];
    kids.sort(byActivity);
    for (let j = 0; j < kids.length; j++) {
      const kid = kids[j];
      if (seen[kid]) continue;
      seen[kid] = true;
      rows.push(buildPickerRow(byId[kid], titles, nowEpoch, depth, byId, null));
      emitChildren(kid, depth + 1);
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.kind === "single") {
      if (!seen[entry.id]) {
        seen[entry.id] = true;
        rows.push(buildPickerRow(byId[entry.id], titles, nowEpoch, 0, byId, null));
      }
      emitChildren(entry.id, 1);
    } else {
      const group = groups[entry.key];
      for (let m = 0; m < group.members.length; m++) {
        const mid = group.members[m];
        if (!seen[mid]) {
          seen[mid] = true;
          rows.push(buildPickerRow(byId[mid], titles, nowEpoch, 1, byId, {
            id: group.id, label: group.label, size: group.size, first: m === 0,
          }));
        }
        emitChildren(mid, 2);
      }
    }
  }
  return rows;
}

// -- shared chrome -----------------------------------------------------------

function Notice(props) {
  return _jsxs("div", { className: "ctxmon-note", children: [
    _jsx("div", { className: "ctxmon-title", children: props.title }),
    props.body ? _jsx("div", { className: "ctxmon-muted", children: props.body }) : null,
    props.action ? _jsx("div", { style: { marginTop: "6px" }, children: props.action }) : null,
  ] });
}

function LinkButton(props) {
  const className = props.className
    ? "ctxmon-link " + props.className
    : "ctxmon-link";
  return _jsx("button", {
    className: className,
    onClick: props.onClick,
    title: props.title || "",
    type: "button",
    children: props.children,
  });
}

/** One panel: title bar, an optional full-width header bar directly below
 *  the head, and content that fills the panel. The panel scrolls inside its
 *  own bounds, so a tall panel never forces a page scroll. */
function Panel(props) {
  return _jsxs("section", {
    className: "ctxmon-panel" + (props.className ? " " + props.className : ""),
    children: [
      _jsxs("div", { className: "ctxmon-panel-head", children: [
        _jsx(Codicon, { name: props.icon }),
        _jsx("span", { className: "ctxmon-panel-title", children: props.title }),
        props.trailing ? _jsx("span", { className: "ctxmon-panel-meta", children: props.trailing }) : null,
        props.headAction || null,
      ] }),
      props.headerBar || null,
      _jsx("div", { className: "ctxmon-panel-body", children: props.children }),
    ],
  });
}

/** One KPI: micro label over a value. */
function Kpi(props) {
  return _jsxs("div", { className: "ctxmon-kpi", children: [
    _jsx("span", { className: "ctxmon-kpi-label", children: props.label }),
    _jsx("span", { className: "ctxmon-kpi-value", children: props.value }),
    props.sub ? _jsx("span", { className: "ctxmon-kpi-sub", children: props.sub }) : null,
  ] });
}

/** Hover state machine for segmented bars. Extracted so the node harness can
 *  drive the timing without a React runtime. publish receives the current
 *  { hoverKey, tipKey } after every transition. enter(key) outlines that
 *  segment and starts the tooltip timer. leave() clears the outline, the
 *  tooltip, and the pending timer. The timers argument overrides the global
 *  timer functions. */
function createHoverController(publish, delayMs, timers) {
  const schedule = (timers && timers.set) || setTimeout;
  const cancel = (timers && timers.clear) || clearTimeout;
  let hoverKey = null;
  let tipKey = null;
  let timer = null;
  function publishState() {
    publish({ hoverKey: hoverKey, tipKey: tipKey });
  }
  return {
    enter: function (key) {
      hoverKey = key;
      if (timer !== null) cancel(timer);
      timer = schedule(function () {
        timer = null;
        tipKey = key;
        publishState();
      }, delayMs);
      publishState();
    },
    leave: function () {
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
      hoverKey = null;
      tipKey = null;
      publishState();
    },
    dispose: function () {
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
    },
  };
}

/** React wrapper for the hover controller: one state mirror for render and
 *  pending timer cleanup on unmount. */
function useSegmentHover() {
  const [state, setState] = useState({ hoverKey: null, tipKey: null });
  const ref = useRef(null);
  if (ref.current === null) {
    ref.current = createHoverController(setState, TOOLTIP_DELAY_MS);
  }
  useEffect(function () {
    return function () { ref.current.dispose(); };
  }, []);
  return { hoverKey: state.hoverKey, tipKey: state.tipKey, controller: ref.current };
}

/** Class for one bar segment. The hovered segment takes the outline class,
 *  every other segment keeps the plain class. */
function segmentClass(key, hoverKey) {
  return "ctxmon-seg" + (hoverKey !== null && key === hoverKey ? " ctxmon-seg-on" : "");
}

/** Left anchor for the segment tooltip: the segment center clamped so the
 *  tooltip never leaves the bar ends. */
function tipLeft(center) {
  return Math.min(92, Math.max(8, center));
}

/** One segmented bar with the shared hover interaction. Every segment is a
 *  hover target: hovering outlines that segment only and, after a 1000 ms
 *  delay, shows a tooltip naming the segment type. Mouse leave clears the
 *  outline, the tooltip, and the pending timer. The requests bar and both
 *  panel header bars render through this component, so the interaction ships
 *  once. */
function SegmentBar(props) {
  const segments = props.segments || [];
  const hover = useSegmentHover();
  const track = [];
  let cumulative = 0;
  let tipCenter = null;
  let tipLabel = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const center = tipLeft(cumulative + seg.percent / 2);
    cumulative += seg.percent;
    if (hover.tipKey === seg.key) {
      tipCenter = center;
      tipLabel = seg.label;
    }
    track.push(_jsx("span", {
      className: segmentClass(seg.key, hover.hoverKey),
      onMouseEnter: function () { hover.controller.enter(seg.key); },
      onMouseLeave: hover.controller.leave,
      style: { width: seg.percent + "%", background: seg.color },
    }, seg.key));
  }
  const children = [_jsx("span", { className: "ctxmon-segtrack", children: track })];
  if (hover.tipKey !== null && tipLabel !== null) {
    children.push(_jsx("span", {
      className: "ctxmon-segtip",
      style: { left: tipCenter + "%" },
      children: tipLabel,
    }));
  }
  return _jsx("span", { className: props.className, children: children });
}

/** Stacked token usage bar for one attempt row. The ordered path: when the
 *  breakdown carries a sequence, one segment renders per message in stored
 *  order, colored by role. When contextMax is known, widths scale against the
 *  window and the unfilled track shows the free context. The fallback path:
 *  without a sequence the row renders the aggregated bar, self-relative.
 *  Per segment hover outlines the segment and names it after a 1 s delay.
 *  Renders nothing when the breakdown carries no tokens, so the row degrades
 *  to totals. */
function UsageBar(props) {
  let segments = sequenceSegments(props.breakdown);
  if (segments) {
    segments = windowSegments(segments, props.contextMax);
  } else {
    segments = usageSegments(props.breakdown);
  }
  if (!segments) return null;
  return _jsx(SegmentBar, { className: "ctxmon-usagebar", segments: segments });
}

/** Row ribbon: a thin strip at the row's leading edge. The color is the
 *  header bar segment color at the same index, built once per panel from one
 *  array, so a ribbon and its segment can never diverge. The strip inherits
 *  the step token with its hex fallback, so both themes render. */
function RowRibbon(props) {
  return _jsx("span", {
    className: "ctxmon-ribbon",
    style: { background: props.color },
    "aria-hidden": "true",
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

// -- summary band ------------------------------------------------------------

/** The summary band: live context KPIs of the focused session on the left,
 *  attempts and token growth of the displayed session on the right. Each
 *  cluster names its session so the two can never blur into one. */
function SummaryBand(props) {
  const breakdown = props.breakdown;
  const usage = props.usage;
  const turns = props.turns || [];
  const pct = usagePercent(usage);
  const shownPct = pct !== null
    ? pct
    : (breakdown && typeof breakdown.context_percent === "number" ? breakdown.context_percent : null);
  const used = breakdown ? breakdown.context_used : (usage && usage.context_used);
  const max = breakdown ? breakdown.context_max : (usage && usage.context_max);
  const model = (breakdown && breakdown.model) || (usage && usage.model) || "-";
  const spark = sparkData(turns.map(function (turn) { return turn.approx_input_tokens; }));

  if (!breakdown && shownPct === null) {
    return _jsxs("div", { className: "ctxmon-summary ctxmon-muted", children: [
      "Live context: the focused session" +
        (props.focusedLabel ? " " + props.focusedLabel : "") +
        " has no live numbers yet. Numbers arrive once a turn has run.",
    ] });
  }

  return _jsxs("div", { className: "ctxmon-summary", children: [
    _jsxs("div", { className: "ctxmon-cluster", children: [
      _jsx("span", { className: "ctxmon-cluster-label", children:
        "focused · " + (props.focusedLabel || "unknown") }),
      _jsxs("div", { className: "ctxmon-cluster-row", children: [
        _jsx(Kpi, { label: "context", value: shownPct === null ? "-" : Math.round(shownPct) + "%" }),
        _jsx(Kpi, { label: "window", value: max ? compact(used || 0) + " / " + compact(max) : "-", sub: "tok" }),
        _jsx(Kpi, { label: "model", value: model }),
      ] }),
    ] }),
    _jsxs("div", { className: "ctxmon-cluster", children: [
      _jsx("span", { className: "ctxmon-cluster-label", children:
        props.sessionLabel || "no session selected" }),
      _jsxs("div", { className: "ctxmon-cluster-row", children: [
        _jsx(Kpi, { label: "attempts", value: String(turns.length) }),
        _jsxs("div", { className: "ctxmon-spark", children: [
          _jsx("span", { className: "ctxmon-kpi-label", children:
            spark ? "growth · " + turns.length + " attempts" : "growth" }),
          spark
            ? _jsxs("svg", {
                viewBox: "0 0 100 30",
                preserveAspectRatio: "none",
                "aria-hidden": "true",
                children: [
                  _jsx("polyline", {
                    points: spark.points,
                    fill: "none",
                    stroke: "var(--ui-accent)",
                    strokeWidth: 1.5,
                    vectorEffect: "non-scaling-stroke",
                  }),
                  _jsx("circle", { cx: spark.cx, cy: spark.cy, r: 2, fill: "var(--ui-accent)" }),
                ],
              })
            : _jsx("span", { className: "ctxmon-muted", children: "single attempt or no token estimates" }),
        ] }),
      ] }),
    ] }),
  ] });
}

// -- attempts ----------------------------------------------------------------

/** The attempts panel: every captured API request for the selected session.
 *  Each row is two fixed lines: status, chronological number, time, delta
 *  chip, status text, duration on top; aux chip, tools, messages, prompt
 *  size, host estimate, and model below. An ordered token bar sits under the
 *  facts when the turn carries a breakdown sequence, and it scales against
 *  the context window while contextMax is known. The number is the
 *  1-based position in the turns list, which the backend sorts by
 *  started_at ASC, so labels never reuse or skip across session rotation.
 *  Clicking a row selects it for the detail panels. Rows carry no native
 *  title tooltip; the full request text stays in the detail panels. */
function AttemptsPanel(props) {
  const turns = props.turns || [];
  const session = props.session || {};
  return _jsx(Panel, {
    className: "ctxmon-area-attempts",
    icon: "history",
    title: "Requests sent to the model",
    trailing: turns.length ? turns.length + (turns.length === 1 ? " attempt" : " attempts") : "none",
    children: _jsxs("div", { className: "ctxmon-stack", children: [
      _jsx("div", {
        className: "ctxmon-muted ctxmon-session-line",
        children: [
          session.session_id ? "session " + lastSegment(session.session_id) : "no session selected",
          session.childOf ? " · child of " + lastSegment(session.childOf) : "",
          typeof session.request_count === "number"
            ? " · " + compact(session.request_count) + " requests · last " + fmtAt(session.last_activity)
            : "",
        ].join(""),
      }),
      turns.length
        ? _jsx("div", { className: "ctxmon-rowlist", children: turns.map((turn, index) => {
            const selected = props.selectedId === turn.api_request_id;
            const delta = index > 0
              ? deltaLabel(turns[index - 1].approx_input_tokens, turn.approx_input_tokens)
              : null;
            const facts = attemptFacts(turn);
            return _jsxs("button", {
              className: "ctxmon-arow" + (selected ? " ctxmon-arow-on" : ""),
              onClick: () => props.onSelect(turn.api_request_id),
              type: "button",
              children: [
                _jsxs("span", { className: "ctxmon-arow-top", children: [
                  _jsx("span", { className: "ctxmon-dot " + statusDotClass(turn.status), "aria-hidden": "true" }),
                  _jsx("span", { className: "ctxmon-num ctxmon-mono", children: "#" + (index + 1) }),
                  _jsx("span", { className: "ctxmon-time ctxmon-mono", children: fmtTime(turn.started_at) }),
                  delta !== null ? _jsx("span", { className: "ctxmon-delta ctxmon-mono", children: delta }) : null,
                  _jsx("span", { className: "ctxmon-spacer" }),
                  turn.status ? _jsx("span", { className: "ctxmon-muted ctxmon-nowrap", children: turn.status }) : null,
                  _jsx("span", { className: "ctxmon-muted ctxmon-nowrap", children: fmtDuration(turn.duration_ms) }),
                ] }),
                _jsxs("span", { className: "ctxmon-arow-sub", children: [
                  turn.aux_task
                    ? _jsx("span", { className: auxChipClass(turn.aux_task), children: turn.aux_task })
                    : null,
                ].concat(facts.map(function (fact) {
                  return _jsx("span", { children: fact }, fact);
                })),
                }),
                _jsx(UsageBar, { breakdown: turn.breakdown, contextMax: props.contextMax }),
              ],
            }, turn.api_request_id);
          }) })
        : _jsx("div", { className: "ctxmon-muted", children: "No captured requests for this session yet." }),
    ] }),
  });
}

// -- detail panels -----------------------------------------------------------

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

function sectionKey(section) {
  return (section.label || "") + ":" + (section.start || 0);
}

/** System prompt sections. Each row carries the section label, chars, and
 *  token estimate, plus a ribbon in its header bar segment color. A
 *  full-width header bar below the panel head shows each section share of
 *  the prompt in the shared qualitative palette. Clicking a row expands the
 *  section text in place, one item open at a time. The page remounts the
 *  panel per attempt. */
function SectionsPanel(props) {
  const sections = (props.detail && props.detail.sections) || [];
  const [openKey, setOpenKey] = useState(null);
  let totalChars = 0;
  for (let i = 0; i < sections.length; i++) {
    totalChars += Math.max(0, (sections[i].end || 0) - (sections[i].start || 0));
  }
  const colors = useMemo(() => barColors("sec", BAR_PALETTE, sections.length), [sections.length]);
  const headerSegments = sections.map(function (section, index) {
    const chars = Math.max(0, (section.end || 0) - (section.start || 0));
    return {
      key: sectionKey(section),
      label: section.label || "(unnamed)",
      percent: rawSharePercent(chars, totalChars),
      color: colors[index],
    };
  });
  return _jsx(Panel, {
    className: "ctxmon-area-sections",
    icon: "file",
    title: "System prompt sections",
    trailing: sections.length
      ? sections.length + " sections · ~" + compact(estTokens(totalChars)) + " tok est."
      : "none",
    headerBar: sections.length
      ? _jsx(SegmentBar, { className: "ctxmon-headerbar", segments: headerSegments })
      : null,
    children: sections.length
      ? _jsx("div", { className: "ctxmon-rowlist", children: sections.map((section, index) => {
          const chars = Math.max(0, (section.end || 0) - (section.start || 0));
          const key = sectionKey(section);
          const open = key === openKey;
          return _jsxs("div", { className: "ctxmon-item", children: [
            _jsxs("button", {
              className: "ctxmon-row" + (open ? " ctxmon-row-on" : ""),
              onClick: () => setOpenKey(open ? null : key),
              type: "button",
              children: [
                _jsx(RowRibbon, { color: colors[index] }),
                _jsx("span", { className: "ctxmon-label", children: section.label }),
                _jsx("span", { className: "ctxmon-muted", children: compact(chars) + " chars" }),
                _jsx("span", { className: "ctxmon-muted", children: "~" + compact(estTokens(chars)) + " tok" }),
              ],
            }),
            open ? _jsx("pre", { className: "ctxmon-pre", children: section.text }) : null,
          ] }, key);
        }) })
      : _jsx("div", { className: "ctxmon-muted", children: "No classified sections in this capture." }),
  });
}

/** Tool schemas sent. Rows sort by client-computed schema size descending.
 *  Each row carries a ribbon in its header bar segment color. A full-width
 *  header bar below the panel head shows each schema size in the
 *  shared qualitative palette, measured against the largest schema as today.
 *  Clicking a row expands the full schema in place. */
function ToolsPanel(props) {
  const tools = (props.detail && props.detail.tools) || [];
  const [openKey, setOpenKey] = useState(null);
  const rows = sortedTools(tools);
  const maxSize = rows.length ? rows[0].size : 0;
  const colors = useMemo(() => barColors("tool", BAR_PALETTE, rows.length), [rows.length]);
  const headerSegments = rows.map(function (row, index) {
    const key = toolName(row.tool) || "(unnamed)";
    return {
      key: key,
      label: key,
      percent: sharePercent(row.size, maxSize),
      color: colors[index],
    };
  });
  return _jsx(Panel, {
    className: "ctxmon-area-tools",
    icon: "wrench",
    title: "Tools sent",
    trailing: tools.length ? String(tools.length) : "none",
    headerBar: rows.length
      ? _jsx(SegmentBar, { className: "ctxmon-headerbar", segments: headerSegments })
      : null,
    children: rows.length
      ? _jsx("div", { className: "ctxmon-rowlist", children: rows.map((row, index) => {
          const tool = row.tool;
          const parameters = toolParameters(tool);
          const propertyCount = parameters && parameters.properties ? Object.keys(parameters.properties).length : 0;
          const key = toolName(tool) || "(unnamed)";
          const open = key === openKey;
          return _jsxs("div", { className: "ctxmon-item", children: [
            _jsxs("button", {
              className: "ctxmon-row" + (open ? " ctxmon-row-on" : ""),
              onClick: () => setOpenKey(open ? null : key),
              type: "button",
              children: [
                _jsx(RowRibbon, { color: colors[index] }),
                _jsx("span", { className: "ctxmon-label ctxmon-mono", children: key }),
                _jsx("span", { className: "ctxmon-muted", children: compact(toolDescription(tool).length) + " chars" }),
                _jsx("span", { className: "ctxmon-muted", children: propertyCount + " params" }),
              ],
            }),
            open ? _jsx("pre", { className: "ctxmon-pre", children: JSON.stringify(tool, null, 2) }) : null,
          ] }, key);
        }) })
      : _jsx("div", { className: "ctxmon-muted", children: (props.detail && props.detail.tool_count) > 0
          ? "The host capped the hook payload, so the schemas were not captured. The attempt row still shows what was sent."
          : "No tool schemas in this capture." }),
  });
}

/** Messages in the request. Each row carries a role chip tinted by role.
 *  Clicking a row expands the message content in place. When the per-request
 *  cap trimmed the history, sentCount carries the hook's pre-trim count and
 *  a muted line names the gap so the panel never disagrees with the row. */
function MessagesPanel(props) {
  const messages = (props.detail && props.detail.messages) || [];
  const [openKey, setOpenKey] = useState(null);
  const sentCount = typeof props.sentCount === "number" ? props.sentCount : null;
  const trimmed = sentCount !== null && messages.length < sentCount;
  return _jsx(Panel, {
    className: "ctxmon-area-messages",
    icon: "person",
    title: "Messages",
    trailing: messages.length ? String(messages.length) : "none",
    children: [
      trimmed
        ? _jsx("div", {
            className: "ctxmon-muted",
            children: messages.length + " of " + sentCount
              + " messages stored, the per-request cap trimmed the rest.",
          })
        : null,
      messages.length
        ? _jsx("div", { className: "ctxmon-rowlist", children: messages.map((message, index) => {
          const key = String(index);
          const open = key === openKey;
          const toolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls.length : 0;
          return _jsxs("div", { className: "ctxmon-item", children: [
            _jsxs("button", {
              className: "ctxmon-row" + (open ? " ctxmon-row-on" : ""),
              onClick: () => setOpenKey(open ? null : key),
              type: "button",
              children: [
                _jsx("span", { className: "ctxmon-num ctxmon-mono", children: "#" + index }),
                _jsx("span", { className: "ctxmon-role ctxmon-role-" + roleClass(message && message.role),
                  children: (message && message.role) || "?" }),
                _jsx("span", { className: "ctxmon-spacer" }),
                toolCalls ? _jsx("span", { className: "ctxmon-muted", children: toolCalls + " tool calls" }) : null,
                _jsx("span", { className: "ctxmon-muted", children: compact(messageChars(message)) + " chars" }),
              ],
            }),
            open ? _jsx("pre", { className: "ctxmon-pre", children: messageText(message) }) : null,
          ] }, key);
        }) })
      : _jsx("div", { className: "ctxmon-muted", children: "No messages in this capture." }),
    ],
  });
}

// -- compaction markers and diffs ---------------------------------------------

// Bracketed heads the committed compaction artifacts carry. The bracket is
// part of the prefix; a match without it hits zero rows. Markers are version
// tolerant: a missing marker falls back to the kept and discarded diff lists.
// A row never fails on markers. Main-session compactions embed the summary
// block mid-message, so the clean startsWith rule alone shows nothing there.
const SUMMARY_MARKER = "[CONTEXT COMPACTION";
const RESTATED_MARKER = "[STILL IN PROGRESS";
// Boundary set for the embedded summary block, mapped 2026-12-16 from the
// live store read-only. Compaction ids 6, 10, 12 embed the block in an
// assistant carrier message; ids 7, 8, 9, 11, 13 keep the clean marker
// message. All eight blocks carry the summary end line exactly once. When it
// is present it ends the extraction. When it is absent, the first structural
// head at a line start ends it; line-start matching skips marker prefixes the
// summary body quotes mid-line. Otherwise the extraction takes the rest of
// the content. [ARCHIVE] and [Context Recovery] do not occur in the live
// store or in the installed host; they stay as fallback candidates. Tool
// results quote old compaction blocks, so role tool never matches.
const SUMMARY_END_MARKER = "--- END OF CONTEXT SUMMARY";
const STRUCTURAL_HEADS = [RESTATED_MARKER, "[ARCHIVE", "[Context Recovery", "[END OF"];

/** Marker of a committed compaction artifact. "summary" for the committed
 *  summary message, "restated" for the restated active request, null
 *  otherwise. Only string content is matched. */
function messageMarker(message) {
  const content = message && message.content;
  if (typeof content !== "string") return null;
  if (content.startsWith(SUMMARY_MARKER)) return "summary";
  if (content.startsWith(RESTATED_MARKER)) return "restated";
  return null;
}

/** The first message carrying the summary marker. Null when no marker is
 *  present, so the caller falls back to the diff lists. */
function findSummaryMessage(messages) {
  const rows = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < rows.length; i++) {
    if (messageMarker(rows[i]) === "summary") return rows[i];
  }
  return null;
}

/** Index of the first occurrence of head at a line start at or after from.
 *  Returns -1 when none follows. Line-start matching skips marker prefixes
 *  quoted mid-line inside a summary body. */
function findLineStartHead(content, from, head) {
  let at = from;
  for (;;) {
    at = content.indexOf(head, at);
    if (at < 0) return -1;
    if (at === 0 || content.charAt(at - 1) === "\n") return at;
    at = at + head.length;
  }
}

/** Extract the committed summary block from content that embeds it. The
 *  block runs from the marker to the summary end marker when present, else
 *  to the first structural head at a line start, else to the end of the
 *  content. Trailing whitespace is trimmed. Null when the marker is absent
 *  or the content is not a string. */
function extractEmbeddedSummary(content) {
  if (typeof content !== "string") return null;
  const pos = content.indexOf(SUMMARY_MARKER);
  if (pos < 0) return null;
  let end = content.length;
  const endPos = content.indexOf(SUMMARY_END_MARKER, pos);
  if (endPos >= 0) {
    end = endPos;
  } else {
    for (let i = 0; i < STRUCTURAL_HEADS.length; i++) {
      const headPos = findLineStartHead(content, pos, STRUCTURAL_HEADS[i]);
      if (headPos >= 0 && headPos < end) end = headPos;
    }
  }
  return content.slice(pos, end).replace(/\s+$/, "");
}

/** The first message that can carry an embedded summary: role user,
 *  assistant, or system, content containing the marker. Returns the
 *  extracted block text, or null when no message matches. */
function findEmbeddedSummary(messages) {
  const rows = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const role = row && row.role;
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    const text = extractEmbeddedSummary(row && row.content);
    if (text !== null) return text;
  }
  return null;
}

/** Client-side kept and discarded diff between two request records. Compares
 *  messages by JSON content. Kept = messages in after missing from before.
 *  Discarded = messages in before missing from after. */
function compactionDiff(beforeMessages, afterMessages) {
  const before = Array.isArray(beforeMessages) ? beforeMessages : [];
  const after = Array.isArray(afterMessages) ? afterMessages : [];
  const beforeKeys = {};
  const afterKeys = {};
  let i;
  for (i = 0; i < before.length; i++) beforeKeys[JSON.stringify(before[i])] = true;
  for (i = 0; i < after.length; i++) afterKeys[JSON.stringify(after[i])] = true;
  const kept = [];
  const discarded = [];
  for (i = 0; i < after.length; i++) {
    if (!beforeKeys[JSON.stringify(after[i])]) kept.push(after[i]);
  }
  for (i = 0; i < before.length; i++) {
    if (!afterKeys[JSON.stringify(before[i])]) discarded.push(before[i]);
  }
  return { kept: kept, discarded: discarded };
}

/** Fetch the linked before and after request records and derive the detail:
 *  the committed summary text when a stage finds one, and the kept and
 *  discarded diff. The summary extracts in two stages: the first message
 *  whose content starts with the marker, else the first user, assistant, or
 *  system message whose content embeds the marker. A missing record degrades
 *  to an empty message list, so a null after link leaves the diff against an
 *  empty before set and no summary. */
async function loadCompactionDetail(row) {
  const beforeRid = row.before && row.before.api_request_id;
  const afterRid = row.after && row.after.api_request_id;
  const beforeRec = beforeRid ? await apiRequest(beforeRid) : null;
  const afterRec = afterRid ? await apiRequest(afterRid) : null;
  const beforeMessages = beforeRec && Array.isArray(beforeRec.messages) ? beforeRec.messages : [];
  const afterMessages = afterRec && Array.isArray(afterRec.messages) ? afterRec.messages : [];
  const diff = compactionDiff(beforeMessages, afterMessages);
  const summaryMsg = findSummaryMessage(afterMessages);
  const summary = summaryMsg ? messageText(summaryMsg) : findEmbeddedSummary(afterMessages);
  return {
    summary: summary,
    kept: diff.kept,
    discarded: diff.discarded,
  };
}

/** One compaction link. A null link draws as plain text; otherwise it is a
 *  button that pins the linked session and selects the request. The label
 *  carries the 1-based index of the request inside its own session. */
function CompactionLink(props) {
  const link = props.link;
  if (!link || !link.api_request_id) {
    return _jsx("span", {
      className: "ctxmon-muted ctxmon-nowrap",
      children: props.label + ": none",
    });
  }
  return _jsx("button", {
    className: "ctxmon-link",
    onClick: () => {
      if (typeof props.onJump === "function") props.onJump(link.session_id, link.api_request_id);
    },
    title: "Pin session " + (link.session_id || "unknown") + " and open request #" + link.index,
    type: "button",
    children: props.label + " #" + link.index,
  });
}

/** One message row inside a kept or discarded list. Carries the marker chip
 *  when the message is a compaction artifact, the role chip, and the char
 *  count. Reading a row needs no click. */
function MessageDiffRow(props) {
  const message = props.message;
  const marker = messageMarker(message);
  return _jsxs("div", { className: "ctxmon-cdiff-row", children: [
    marker
      ? _jsx("span", { className: "ctxmon-marker ctxmon-marker-" + marker,
          children: marker === "summary" ? "summary" : "restated request" })
      : null,
    _jsx("span", { className: "ctxmon-role ctxmon-role-" + roleClass(message && message.role),
      children: (message && message.role) || "?" }),
    _jsx("span", { className: "ctxmon-spacer" }),
    _jsx("span", { className: "ctxmon-muted", children: compact(messageChars(message)) + " chars" }),
  ] });
}

/** Expanded compaction detail. Fetches the linked before and after records,
 *  then shows the committed summary text, the kept and discarded diff counts
 *  with expandable lists, and the compression link. The summary is the
 *  primary content and extracts in two stages; the diff lists stay
 *  secondary. When neither stage finds a summary, the detail shows an
 *  explicit muted note instead of silence. */
function CompactionDetail(props) {
  const row = props.row;
  const [openList, setOpenList] = useState(null);
  const detailQ = useQuery({
    queryKey: [...PREFIX, "compaction-detail", row.id],
    queryFn: () => loadCompactionDetail(row),
    enabled: Boolean(row),
    staleTime: STALE_MS,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  if (detailQ.error) {
    return _jsx("div", {
      className: "ctxmon-muted",
      children: "Compaction detail failed: " + errorMessage(detailQ.error),
    });
  }
  if (!detailQ.data) {
    return _jsx("div", { className: "ctxmon-muted", children: "Loading compaction detail..." });
  }
  const detail = detailQ.data;
  const keptOpen = openList === "kept";
  const discardedOpen = openList === "discarded";
  return _jsxs("div", { className: "ctxmon-cdetail", children: [
    detail.summary
      ? _jsxs("div", { children: [
          _jsx("div", { className: "ctxmon-cdetail-label", children: "Committed summary" }),
          _jsx("pre", { className: "ctxmon-pre ctxmon-cdetail-summary", children: detail.summary }),
        ] })
      : _jsx("div", { className: "ctxmon-muted", children: "Summary not captured for this compaction." }),
    _jsxs("div", { className: "ctxmon-cdiff", children: [
      _jsxs("button", {
        className: "ctxmon-link",
        onClick: () => setOpenList(keptOpen ? null : "kept"),
        type: "button",
        children: "kept " + detail.kept.length + (keptOpen ? " (hide)" : " (show)"),
      }),
      keptOpen
        ? _jsx("div", { className: "ctxmon-cdiff-list", children: detail.kept.map((message, index) =>
            _jsx(MessageDiffRow, { message: message }, String(index))) })
        : null,
      _jsxs("button", {
        className: "ctxmon-link",
        onClick: () => setOpenList(discardedOpen ? null : "discarded"),
        type: "button",
        children: "discarded " + detail.discarded.length + (discardedOpen ? " (hide)" : " (show)"),
      }),
      discardedOpen
        ? _jsx("div", { className: "ctxmon-cdiff-list", children: detail.discarded.map((message, index) =>
            _jsx(MessageDiffRow, { message: message }, String(index))) })
        : null,
    ] }),
    row.compression && row.compression.api_request_id
      ? _jsx(CompactionLink, { label: "compression", link: row.compression, onJump: props.onJump })
      : null,
  ] });
}

/** Compaction events for the selected session. Each row names what was
 *  compacted and what was saved, carries a link row to the before, after, and
 *  compression requests, and expands to the committed summary and the kept and
 *  discarded diff. One row is open at a time. The source is the host's
 *  post_compaction hook. The hook captures a compaction only while the plugin
 *  is loaded, so older events are not recoverable. */
function CompactionsPanel(props) {
  const data = props.compactionsQ && props.compactionsQ.data;
  const rows = (data && data.compactions) || [];
  const [openId, setOpenId] = useState(null);
  return _jsx(Panel, {
    className: "ctxmon-area-compactions",
    icon: "archive",
    title: "Compactions",
    trailing: rows.length ? String(rows.length) : "none",
    children: rows.length
      ? _jsx("div", { className: "ctxmon-rowlist", children: rows.map((row) => {
          const open = openId === row.id;
          return _jsxs("div", { className: "ctxmon-crow", children: [
            _jsxs("div", { className: "ctxmon-crow-head", children: [
              _jsx("span", { className: "ctxmon-muted ctxmon-nowrap ctxmon-mono", children: fmtStamp(row.at) }),
              _jsx("span", {
                className: "ctxmon-label",
                children: (row.kind || "compaction") + (row.reason ? " · " + row.reason : ""),
              }),
              _jsx("span", {
                className: "ctxmon-muted ctxmon-nowrap",
                children: typeof row.before_tokens === "number"
                  ? compact(row.before_tokens) + " → " +
                    (typeof row.after_tokens === "number" ? compact(row.after_tokens) : "?") + " tok"
                  : "tokens unknown",
              }),
              typeof row.before_tokens === "number" && typeof row.after_tokens === "number"
                ? _jsx("span", { className: "ctxmon-delta ctxmon-saved ctxmon-mono",
                    children: compact(row.after_tokens - row.before_tokens) })
                : null,
              typeof row.messages_removed === "number"
                ? _jsx("span", { className: "ctxmon-muted ctxmon-nowrap", children: row.messages_removed + " msgs" })
                : null,
              _jsx("button", {
                className: "ctxmon-link",
                onClick: () => setOpenId(open ? null : row.id),
                title: open ? "Hide compaction detail" : "Show compaction detail",
                type: "button",
                children: open ? "Hide" : "Detail",
              }),
            ] }),
            _jsxs("div", { className: "ctxmon-clinks", children: [
              _jsx(CompactionLink, { label: "before", link: row.before, onJump: props.onJump }),
              _jsx(CompactionLink, { label: "after", link: row.after, onJump: props.onJump }),
              _jsx(CompactionLink, { label: "compression", link: row.compression, onJump: props.onJump }),
            ] }),
            open ? _jsx(CompactionDetail, { onJump: props.onJump, row: row }) : null,
          ] }, row.id);
        }) })
      : _jsx("div", {
          className: "ctxmon-muted",
          children: "No compactions recorded for this session. The hook records compactions that happen while the plugin is loaded; older events are not recoverable.",
        }),
  });
}

/** The raw capture: the full stored record as JSON. Scrolls inside the panel.
 *  The head button copies the JSON: the clipboard API runs first, a temporary
 *  textarea with execCommand is the fallback. The button text swaps to
 *  "Copied" for 1.5 s, then back; a failure shows "Copy failed". */
function RawPanel(props) {
  const [copyState, setCopyState] = useState("idle");
  const timerRef = useRef(null);
  const detail = props.detail;
  const onCopy = () => {
    if (!detail) return;
    const text = JSON.stringify(detail, null, 2);
    copyText(text).then((ok) => {
      setCopyState(ok ? "copied" : "failed");
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopyState("idle"), 1500);
    });
  };
  const label = copyState === "copied"
    ? "Copied"
    : (copyState === "failed" ? "Copy failed" : "Copy");
  return _jsx(Panel, {
    className: "ctxmon-area-raw",
    icon: "code",
    title: "Raw capture",
    trailing: detail ? "JSON" : "none",
    headAction: detail
      ? _jsx("button", {
          className: "ctxmon-copy-btn",
          onClick: onCopy,
          title: "Copy the raw capture as JSON",
          type: "button",
          children: label,
        })
      : null,
    children: detail
      ? _jsx("pre", { className: "ctxmon-pre", children: JSON.stringify(detail, null, 2) })
      : _jsx("div", { className: "ctxmon-muted", children: "No capture selected." }),
  });
}

/** Full-text search overlay. The page opens it from the header toggle. It
 *  carries dialog semantics, moves focus in on open, and closes on result
 *  pick or Escape. */
function SearchPanel(props) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const inputRef = useRef(null);
  const searchQ = useQuery({
    queryKey: [...PREFIX, "search", submitted],
    queryFn: () => apiSearch(submitted, 50),
    enabled: Boolean(submitted),
    staleTime: STALE_MS,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (props.open && inputRef.current && typeof inputRef.current.focus === "function") {
      inputRef.current.focus();
    }
  }, [props.open]);
  if (!props.open) return null;
  return _jsxs("div", {
    className: "ctxmon-overlay",
    role: "dialog",
    "aria-label": "Search retained captures",
    onKeyDown: (event) => {
      if (event.key === "Escape") props.onClose();
    },
    children: [
      _jsxs("form", {
        className: "ctxmon-search-form",
        onSubmit: (event) => {
          event.preventDefault();
          setSubmitted(query.trim());
        },
        children: [
          _jsx(Codicon, { name: "search" }),
          _jsx("input", {
            ref: inputRef,
            className: "ctxmon-input",
            onChange: (event) => setQuery(event.target.value),
            placeholder: "Search retained captures",
            type: "text",
            value: query,
          }),
          _jsx("button", { className: "ctxmon-btn", type: "submit", children: "Search" }),
        ],
      }),
      searchQ.data
        ? _jsx("div", { className: "ctxmon-results", children: searchQ.data.results.map((result) => _jsxs("button", {
            className: "ctxmon-row",
            onClick: () => props.onSelect(result),
            type: "button",
            children: [
              _jsx("span", { className: "ctxmon-label", children: titleFor(props.titles, result.session_id) || result.session_id }),
              _jsx("span", { className: "ctxmon-muted", children: [result.model || "-", result.status || ""].join(" / ") }),
              _jsx("span", { className: "ctxmon-muted", children: compact(result.message_count) + " msg, " + compact(result.tool_count) + " tools" }),
              _jsx("span", { className: "ctxmon-muted ctxmon-nowrap", children: fmtAt(result.started_at) }),
            ],
          }, result.api_request_id)) })
        : null,
      searchQ.error ? _jsx("div", { className: "ctxmon-muted", children: "Search failed: " + errorMessage(searchQ.error) }) : null,
      submitted && searchQ.data && searchQ.data.count === 0
        ? _jsx("div", { className: "ctxmon-muted", children: "No captures match this query within retention." })
        : null,
    ],
  });
}

// -- session picker --------------------------------------------------------------

/** The grouped session picker: a button trigger carrying the current label,
 *  request count, and caret that opens an absolutely positioned panel below
 *  it. A compaction lineage renders as one group: an uppercase header states
 *  the conversation title and the member count, then the members chain oldest
 *  first, each continuation marked with an arrow on a purple tint. A lineage
 *  naming an absent member degrades to a standalone row with a branch pill.
 *  Subagent children nest beneath the row they belong to on a blue tint, with
 *  a sub-agent marker and the subagent id. The nesting and the group header
 *  carry the parent identity, so the row does not restate it. Every
 *  row shows the request count and relative time inline. The focused session
 *  carries a focused marker; the selected row an accent border distinct from
 *  hover. Clicking a row selects it; the page closes the panel. */
function SessionPicker(props) {
  const rows = props.rows || [];
  const open = Boolean(props.open);
  const selectedId = props.selectedId || null;
  const focusedId = props.focusedId || null;
  const trigger = _jsxs("button", {
    "aria-expanded": open,
    "aria-haspopup": "listbox",
    "aria-label": "Select session",
    className: "ctxmon-picker-trigger",
    onClick: props.onToggle,
    type: "button",
    children: [
      _jsx("span", { className: "ctxmon-picker-trigger-label", children: props.currentLabel || "Select session" }),
      typeof props.currentCount === "number"
        ? _jsx("span", { className: "ctxmon-picker-trigger-count", children: compact(props.currentCount) + " req" })
        : null,
      _jsx(Codicon, { name: "chevron-down" }),
    ],
  });
  let panel = null;
  if (open) {
    const rowNodes = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.is_group_first) {
        rowNodes.push(_jsxs("div", {
          className: "ctxmon-pgroup-head",
          children: [
            _jsx("span", { className: "ctxmon-pgroup-title", children: row.group_label }),
            _jsx("span", { className: "ctxmon-pgroup-count", children: row.group_size + " sessions" }),
          ],
        }, "group-" + row.group_id));
      }
      const isSelected = selectedId !== null && row.session_id === selectedId;
      const isFocused = focusedId !== null && row.session_id === focusedId;
      let className = "ctxmon-prow";
      if (row.is_member) className += " ctxmon-prow-member";
      if (row.is_child) className += " ctxmon-prow-child";
      if (isSelected) className += " ctxmon-prow-on";
      rowNodes.push(_jsx("button", {
        "aria-selected": isSelected,
        className: className,
        onClick: () => props.onSelect(row.session_id),
        role: "option",
        style: row.depth > 0 ? { marginLeft: row.depth * 14 } : undefined,
        type: "button",
        children: [
          row.is_member && !row.is_group_first
            ? _jsx("span", { "aria-hidden": "true", className: "ctxmon-muted ctxmon-mono", children: "↳" })
            : null,
          _jsx("span", {
            className: row.is_member ? "ctxmon-label ctxmon-mono" : "ctxmon-label",
            children: row.label,
          }),
          row.is_child
            ? _jsx("span", { className: "ctxmon-marker ctxmon-marker-child", children: "sub-agent" })
            : null,
          row.is_child && row.child_subagent_id
            ? _jsx("span", { className: "ctxmon-muted ctxmon-mono", children: row.child_subagent_id })
            : null,
          row.rotated && !row.is_member
            ? _jsx("span", { className: "ctxmon-marker ctxmon-marker-branch", children: "branch" })
            : null,
          row.rotated && !row.is_member && row.predecessor_label
            ? _jsx("span", { className: "ctxmon-muted", children: "from session " + row.predecessor_label })
            : null,
          isFocused
            ? _jsx("span", { className: "ctxmon-marker ctxmon-marker-focused", children: "focused" })
            : null,
          _jsx("span", { className: "ctxmon-num", children: compact(row.request_count) + " req" }),
          _jsx("span", { className: "ctxmon-time", children: row.rel_time }),
        ],
      }, row.session_id));
    }
    panel = _jsx("div", {
      "aria-label": "Sessions",
      className: "ctxmon-picker-panel",
      role: "listbox",
      children: rowNodes.length
        ? rowNodes
        : _jsx("div", { className: "ctxmon-muted", children: "No sessions yet." }),
    });
  }
  return _jsxs("div", { className: "ctxmon-picker", children: [trigger, panel] });
}

// -- page --------------------------------------------------------------------

function ContextMonitorPage() {
  const queryClient = useQueryClient();
  const busy = useValue(host.state.busy);
  const runtimeId = useValue(host.state.focusedSessionId);
  const storedId = useValue(host.state.focusedStoredSessionId);
  const usage = useValue(host.state.focusedUsage);
  const profile = useValue(host.state.focusedSessionProfile) || useValue(host.state.profile) || "";
  const [selectedRid, setSelectedRid] = useState(null);
  const [pinnedSid, setPinnedSid] = useState(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const toggleRef = useRef(null);
  const prevOpenRef = useRef(false);
  const lastSessionRef = useRef(null);
  const pendingSelectRef = useRef(null);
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
  const rows = useMemo(() => sessionTree(sessions, titles), [sessionsQ.data, titles]);
  const session = pinnedSid ? findPinned(sessionsQ.data, pinnedSid) : (sessions.length ? sessions[0] : null);
  const sessionId = session ? session.session_id : null;
  // The trigger carries the displayed session's conversation title, falling
  // back to the row label, plus its request count.
  let selectedRow = null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].session_id === sessionId) { selectedRow = rows[i]; break; }
  }
  const currentLabel = selectedRow ? (selectedRow.title || selectedRow.label) : null;
  const currentCount = selectedRow ? selectedRow.request_count : null;
  const children = childMap(sessionsQ.data);
  const focusedSession = resolveSession(sessionsQ.data, runtimeId, storedId);
  const focusedLabel = sessionLabel(titles, [runtimeId, storedId, focusedSession && focusedSession.session_id]);
  const displayedLabel = sessionLabel(titles, [sessionId]);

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
      if (pendingSelectRef.current) {
        // A compaction link jump parks its request here; apply it once the
        // linked session renders instead of dropping the selection.
        setSelectedRid(pendingSelectRef.current);
        pendingSelectRef.current = null;
      } else {
        setSelectedRid(null);
      }
    }
  }, [sessionId]);

  useEffect(() => {
    if (prevOpenRef.current && !searchOpen && toggleRef.current &&
        typeof toggleRef.current.focus === "function") {
      toggleRef.current.focus();
    }
    prevOpenRef.current = searchOpen;
  }, [searchOpen]);

  useEffect(() => {
    if (!pickerOpen || typeof document === "undefined") return undefined;
    function onKey(event) {
      if (event && event.key === "Escape") setPickerOpen(false);
    }
    function onDown(event) {
      const target = event && event.target;
      if (target && typeof target.closest === "function" && target.closest(".ctxmon-picker")) return;
      setPickerOpen(false);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return function () {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [pickerOpen]);

  /** Compaction link jump: pin the linked session and select the linked
   *  request. A cross-session jump parks the request in pendingSelectRef;
   *  the session-change effect applies it once the linked session renders. */
  const onJumpToRequest = (targetSid, requestId) => {
    if (!targetSid || targetSid === sessionId) {
      setSelectedRid(requestId);
      return;
    }
    pendingSelectRef.current = requestId;
    setPinnedSid(targetSid);
  };

  const turns = (turnsQ.data && turnsQ.data.turns) || [];
  // The newest attempt is the default selection. An explicit pick wins while
  // it belongs to the selected session.
  const ridInTurns = selectedRid && turns.some((turn) => turn.api_request_id === selectedRid);
  const effectiveRid = ridInTurns ? selectedRid : (turns.length ? turns[turns.length - 1].api_request_id : null);
  const selectedTurn = turns.filter(function (turn) {
    return turn.api_request_id === effectiveRid;
  })[0] || null;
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

  // The context window only exists for the focused session: it arrives with
  // the live breakdown RPC. Scale the request bars against the window only
  // while the displayed session is the focused session; a pinned other
  // session keeps self-relative bars. A missing or zero context_max also
  // keeps the bars self-relative.
  const displayedIsFocused = Boolean(session && focusedSession &&
    session.session_id === focusedSession.session_id);
  const focusedContextMax = displayedIsFocused && breakdownQ.data &&
    typeof breakdownQ.data.context_max === "number" &&
    isFinite(breakdownQ.data.context_max) && breakdownQ.data.context_max > 0
    ? breakdownQ.data.context_max
    : 0;

  const captureDisabled = Boolean(health) && health.capture_enabled === false;
  const backendMissing = Boolean(healthQ.error) && !health;

  const header = _jsxs("div", { className: "ctxmon-header", children: [
    _jsx(Codicon, { name: "eye" }),
    _jsx("span", { className: "ctxmon-title", children: "Context Monitor" }),
    rows.length
      ? _jsx(SessionPicker, {
          currentCount: currentCount,
          currentLabel: currentLabel,
          focusedId: focusedSession ? focusedSession.session_id : null,
          onToggle: () => setPickerOpen(!pickerOpen),
          onSelect: (sid) => { setPinnedSid(sid); setPickerOpen(false); },
          open: pickerOpen,
          rows: rows,
          selectedId: sessionId,
        })
      : null,
    pinnedSid
      ? _jsx(LinkButton, { onClick: () => setPinnedSid(null), title: "Stop pinning and follow the last active session", children: "Follow last active" })
      : null,
    _jsxs("button", {
      ref: toggleRef,
      className: "ctxmon-icon-btn",
      onClick: () => setSearchOpen(true),
      title: "Search retained captures",
      "aria-label": "Search retained captures",
      "aria-expanded": searchOpen,
      type: "button",
      children: [_jsx(Codicon, { name: "search" })],
    }),
  ] });

  const notices = [];
  if (backendMissing) {
    notices.push(_jsx(Notice, {
      body: "The dashboard backend route is not reachable for this profile. Enable the plugin and restart the gateway. Live breakdown numbers still work.",
      title: "Context Monitor backend unavailable",
      action: _jsx("code", { children: "hermes plugins enable hermes-context-monitor" }),
    }));
  }
  if (captureDisabled) {
    notices.push(_jsx(Notice, {
      body: "Settings > Plugins > Context Monitor > capture_enabled. Existing captures remain readable.",
      title: "Capture is disabled",
      action: _jsx(LinkButton, { onClick: () => host.navigate("/settings"), children: "Open settings" }),
    }));
  }
  if (health && health.store && health.store.requests === 0 && !captureDisabled) {
    notices.push(_jsx(Notice, {
      body: "The next turn stores the full request: system prompt with sections, tool schemas, messages, and usage. Stored content stays local and is pattern-redacted before the write.",
      title: "Nothing captured yet",
    }));
  }

  const detailKey = "attempt-" + (effectiveRid || "none");
  let middle;
  if (session) {
    middle = _jsxs("div", { className: "ctxmon-grid", children: [
      _jsx(AttemptsPanel, {
        contextMax: focusedContextMax,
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
      }),
      _jsx(SectionsPanel, { key: detailKey, detail: detailQ.data }),
      _jsx(ToolsPanel, { key: detailKey, detail: detailQ.data }),
      _jsx(MessagesPanel, {
        key: detailKey,
        detail: detailQ.data,
        sentCount: selectedTurn ? selectedTurn.message_count : null,
      }),
      _jsx(CompactionsPanel, {
        compactionsQ: compactionsQ,
        key: "compactions-" + (sessionId || "none"),
        onJump: onJumpToRequest,
      }),
      _jsx(RawPanel, { detail: detailQ.data }),
    ] });
  } else if (sessionsQ.data) {
    middle = _jsx("div", { className: "ctxmon-note ctxmon-muted", children: "No captured sessions yet. The next turn stores the full request." });
  } else {
    middle = _jsx("div", { className: "ctxmon-muted", children: "Loading session list..." });
  }

  return _jsxs("div", { className: "ctxmon", children: [
    _jsx("style", { children: PLUGIN_CSS }),
    header,
    _jsx(SearchPanel, {
      open: searchOpen,
      onClose: () => setSearchOpen(false),
      onSelect: (result) => {
        setPinnedSid(result.session_id);
        setSelectedRid(result.api_request_id);
        setSearchOpen(false);
      },
      titles: titles,
    }),
    _jsx(SummaryBand, {
      breakdown: breakdownQ.data,
      focusedLabel: focusedLabel,
      sessionLabel: displayedLabel,
      turns: turns,
      usage: usage,
    }),
    notices,
    middle,
    _jsxs("div", { className: "ctxmon-footer", children: [
      _jsx("span", {
        className: "ctxmon-muted",
        children: health
          ? compact((health.store || {}).requests || 0) + " requests, " + compact((health.store || {}).payload_bytes || 0) + " bytes stored locally"
          : "backend state unknown",
      }),
      health && health.store && health.store.requests > 0
        ? _jsx(LinkButton, {
            className: "ctxmon-link-danger",
            onClick: () => {
              if (window.confirm("Wipe all captured context data?")) {
                void apiClear().then(() => queryClient.invalidateQueries({ queryKey: PREFIX }))
                  .catch(() => host.notify({ kind: "error", message: "Context Monitor: clear failed." }));
              }
            },
            children: "Clear stored data",
          })
        : null,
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
    className: "ctxmon-chip",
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
// exports exist so tests/js/run.mjs and tests/js/snapshot.mjs can exercise
// the pure logic and shallow components without a React runtime.
export const __test = {
  TOOLTIP_DELAY_MS,
  BAR_PALETTE,
  SUMMARY_MARKER,
  SUMMARY_END_MARKER,
  STRUCTURAL_HEADS,
  AttemptsPanel,
  CompactionDetail,
  CompactionLink,
  CompactionsPanel,
  ContextMonitorPage,
  Kpi,
  LinkButton,
  MessageDiffRow,
  MessagesPanel,
  Notice,
  Panel,
  PLUGIN_CSS,
  RawPanel,
  RowRibbon,
  SearchPanel,
  SectionsPanel,
  SegmentBar,
  SessionPicker,
  StatusChip,
  SummaryBand,
  ToolsPanel,
  UsageBar,
  attemptFacts,
  auxChipClass,
  barColors,
  childMap,
  compact,
  compactionDiff,
  createHoverController,
  copyText,
  deltaLabel,
  estTokens,
  extractEmbeddedSummary,
  findEmbeddedSummary,
  findSummaryMessage,
  findLineStartHead,
  fmtDuration,
  fmtStamp,
  fmtTime,
  groupTitle,
  hslToHex,
  hslToRgb,
  messageChars,
  messageMarker,
  qs,
  rawSharePercent,
  relTime,
  resolveSession,
  rgbLuminance,
  roleClass,
  segmentClass,
  sequenceSegments,
  sessionIdShape,
  sessionLabel,
  sessionTree,
  sharePercent,
  sortedTools,
  sparkData,
  solveLightness,
  srgbLinear,
  statusDotClass,
  tipLeft,
  titleFor,
  titleMap,
  toolDescription,
  toolName,
  toolParameters,
  toolSizeBytes,
  usagePercent,
  usageSegments,
  windowSegments,
};