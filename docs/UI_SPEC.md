# UI spec

Spec for the Context Monitor desktop page: layout, components, visual system,
interaction, states. Capture and backend design stay in docs/DESIGN.md.
Wave 12 implements this spec. Direction changes land as dated deltas in
docs/DESIGN.md.

## Current state audit

Numbers come from tests/js/snapshot.mjs, rendered in headless Chrome at
1600x950, dark theme, 12 attempts, 7 sections, 8 tools, 12 messages, measured
2026-12-11.

| Id | Finding | Measured |
|---|---|---|
| C1 | Facts render in one muted color. Status carries no color | 12 of 12 rows gray status text |
| C2 | Every row repeats the filler "sent to the model" | 12 repeats, about 15% of row width |
| C3 | No magnitude encoding: no bars, no trend line | 0 bars, 0 sparklines on the page |
| C4 | The grid gives the least-read surface the widest cell | raw 949x227, messages 470x284 |
| C5 | The search strip stays expanded and unused | 39px of the 950px viewport |
| C6 | The live strip headline matches its labels in size | 0.8125rem KPI vs 0.6875rem label |
| C7 | The compaction reason truncates at panel width | "token..." at a 470px panel |
| C8 | Keyboard focus has no visible style | no focus rule in PLUGIN_CSS |
| C9 | Selection reuses the hover background token | same token in both states |
| C10 | Digits are not tabular, columns of numbers ragged | no font-variant-numeric rule |
| C11 | Attempt rows wrap to two ragged lines | 10 of 12 rows at 52px |

The capture writes three statuses only: pending, ok, error
(context_monitor/capture.py:167,77,93). The approx_input_tokens field is a
hook passthrough and can be null (capture.py:164-165).

## Principles

1. Density with hierarchy. Every number stays visible, ranked by size and weight.
2. Color carries state only: health, role, selection, destructive intent.
   Color decorates nothing.
3. Bars and trends encode magnitude. Prose describes the rest.
4. Above 1100px the page never scrolls. Panels scroll inside their bounds.
5. Theme variables style chrome. Semantic colors carry hex fallbacks.

## Layout

Zones top to bottom. The page column fills the viewport.

| Zone | Height | Content |
|---|---|---|
| header | auto | icon, title, session picker, follow link, search toggle |
| summary | auto | live context KPIs and the growth sparkline |
| grid | 1fr | attempts column plus five detail panels |
| footer | auto | store stats, clear action |
| search overlay | absolute | opens over the grid, no layout row |

The header stays left packed. The right edge stays clear because the window
controls sit there (docs/DESIGN.md wave 8 delta).

Grid areas above 1100px:

```text
"attempts sections tools"
"attempts messages messages"
"attempts compactions raw"
columns: minmax(300px, 1.05fr) minmax(0, 1fr) minmax(0, 1fr)
rows: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 0.62fr)
```

At 1100px and below the grid stacks in one column, the page scrolls, and
panels cap at 320px. The summary band wraps its KPI groups.

## Components

### Header

Icon, title, the session picker, and the follow link stay from wave 11. The
search toggle joins the left packed group, so the right edge stays clear. The
toggle carries an aria-label and title.

The session picker replaces the native select in wave 18 and gained its
hierarchy in wave 19. A trigger button shows the current conversation title
and request count and opens a panel below it. A compaction lineage renders as
one group. An uppercase header states the conversation title and the member
count. The members chain oldest first on a purple tint, each continuation
marked with an arrow. A lineage naming an absent member degrades to a
standalone row with a branch pill.

Subagent children nest beneath the row they belong to on a blue tint, with a
sub-agent marker and the subagent id. The nesting and the group header carry
the parent identity, so the row does not restate it. Groups rank by their
newest member's activity. The panel spans 340px to 520px wide and
scrolls past 440px tall. Rows stretch to the panel width minus their indent.
The focused row and the selected row carry distinct markers. Escape or an
outside click closes the panel.

### Summary band

One card, one row, gap 24px. KPI groups, each a micro label over a value:

| Group | Value | Source | Session it tracks |
|---|---|---|---|
| context | 22% | usagePercent(usage) or breakdown.context_percent | focused |
| window | 45k / 200k tok | context_used / context_max | focused |
| model | qwen4-35b-a3b | breakdown.model or usage.model | focused |
| attempts | 12 | turns.length | displayed |
| growth | sparkline | approx_input_tokens per attempt, oldest to newest | displayed |

The focused groups carry the micro label "focused". The displayed groups carry
the session title or last id segment. This names the two sessions the band can
describe at once.

The sparkline is an SVG polyline, viewBox 0 0 100 30, preserveAspectRatio none,
accent stroke, one dot on the newest point. It carries a text label "growth"
and the attempt count, so the chart is never the only carrier. A null
approx_input_tokens skips that attempt's point. The band degrades to one
caption line until breakdown or usage arrives.

### Attempts panel

Title "Requests sent to the model". Rows are two lines, fixed height, no ragged
wrap:

| Line | Content |
|---|---|
| top | status dot, #N, time, delta chip, status text, duration |
| sub | aux chip, tools, messages, prompt chars with token estimate, host estimate, model |

The row label #N is the 1-based position in the turns list the backend returns.
That list is sorted by started_at ASC. The api_call_count field stops rendering.
The aux chip names aux_task on the attempt sub-line. The compression chip
carries its own class.

The delta chip is the token change against the previous attempt, compacted,
with the sign prepended in code because compact() prints unsigned numbers:
+2.4k, -60k. The first attempt and any null token skip the chip. The filler
"sent to the model" is deleted. Status dots: ok green, error red, pending
amber. The selected row gets a 2px accent left border plus the hover fill.
Rows keep the wave 11 facts inline: a row reads without a click. The row
carries no native title tooltip. The long request name stays in the detail
panels.

### Usage bar

One stacked bar renders per attempt row. The primary path reads
breakdown.sequence: one segment per message in stored order, colored by role.
System renders cyan, user blue, assistant purple, tool orange. Unknown roles
render tertiary. Widths are estTokens shares, chars over 4. The tooltip names
the role and the token estimate. Malformed entries are skipped. A null
breakdown draws no bar. The row degrades to totals.

Rows stored before wave 17 carry no sequence. Those rows fall back to the
aggregated bar: prompt, tools, user, assistant, tool results, other. The
prompt segment renders the whole system prompt. Memory folds into it.

When the displayed session is the focused session, widths scale against the
context window. context_max arrives from the session context_breakdown RPC.
Each segment takes its estTokens over context_max. The unfilled track is the
free context. When the messages overflow the window, every segment scales
down proportionally so the fill clamps at 100 percent. A pinned session or a
missing context_max keeps the bar self-relative.

The whole-bar title is gone. Hovering a segment outlines that segment only
and, after a 1000 ms delay, a tooltip names the segment. Mouse leave clears
the outline, the tooltip, and the pending timer. No tooltip when the pointer
leaves within 1 s.

### Panel header bars

One full-width stacked bar renders directly below the sections and tools panel
heads and spans the panel width. Segments size by relative share: sections by
share of prompt chars, tools by client-computed JSON byte size against the
largest schema.

Both bars draw from one shared qualitative palette. The palette holds 12 hues
30 degrees apart at a fixed saturation of 70. Each hue carries a luminance
target cycled over five levels. A greedy farthest-first assignment picks each
color as the unused candidate farthest from the previous pick in RGB distance.
Counts past 12 double the pool with a luminance-shifted second variant per hue.
The operator dropped panel hue ownership, so the sections cyan family and the
tools wheel are gone.

The worst measured adjacent pair across counts 1 to 36 keeps RGB distance
161.1 and CIE dE76 78.3. The contrast floor keeps 3.33:1 on light and 3.35:1
on dark, both at or above the 3:1 requirement. The assignment is
deterministic. Every step follows the var-with-fallback pattern with a hex
fallback.

The hover interaction is the usage bar interaction: per-segment outline plus
type-name tooltip after 1 s. The type name is the section label or the tool
name. The harness drives the tools bar end to end. Entering a segment starts
the tooltip timer at exactly 1 s. The tooltip names the tool. The entered
segment carries the outline class. Leave clears the outline, the tooltip, and
the pending timer.

### Sections panel

Rows: label, chars, token estimate. The 64px share bar and the visible percent
are gone. A full-width header bar below the panel head shows each section
share of the prompt in the shared palette, one segment per section. Each row
carries a 4px ribbon at its leading edge in the same color as its header bar
segment. Click expands the section text in place, one item open, as today.

### Tools panel

Rows: name in mono, description chars, parameter count. The share bar and the
visible label are gone. A full-width header bar below the panel head shows
each schema size in the shared palette, measured against the
largest schema. Each row carries a 4px ribbon at its leading edge in the same
color as its header bar segment. Rows sort descending, so the fattest schemas
sit first. Click expands the full schema JSON in place.

### Messages panel

Rows: index, role chip, chars, tool-call badge. Role chips tint by role: user
blue, assistant purple, tool orange, system cyan. The chip text stays the
primary text token. Click expands content in place.

### Compactions panel

Rows: compact stamp, kind, reason, before and after tokens, saved chip, message
count. The saved chip is before minus after in green when both numbers exist.
The reason takes the full width and truncates with an ellipsis.

Each row carries a link row with before, after, and compression labels. A null
after link draws as plain text. Clicking a link pins the linked session and
selects the request. Expand shows the committed summary text, the kept
and discarded diff counts with expandable lists, and the compression link.
The summary is the primary content and renders verbatim in the scrollable
summary block. The diff lists stay secondary. One row opens at a time.

The summary extraction runs in two stages. Stage one takes the first message
whose content startsWith the `[CONTEXT COMPACTION` marker, the clean form the
subagent sessions store. Stage two takes the first user, assistant, or system
message whose content contains the marker, the embedded form the main sessions
store inside the prior-context handoff. Role tool never matches, because tool
results quote old compaction blocks.

The embedded block runs from the marker to the summary end line
`--- END OF CONTEXT SUMMARY` when that line follows. Otherwise it runs to the
first structural head at a line start. Otherwise it runs to the end of the
content. The boundary set is the summary end line plus the structural heads
`[STILL IN PROGRESS`, `[ARCHIVE`, `[Context Recovery`, `[END OF`. Line-start
matching skips marker prefixes the summary body quotes mid-line. The set was
mapped from the live store read-only on 2026-12-16 across compaction ids 6,
10, and 12. Both stages can come up empty. The detail then renders "Summary
not captured for this compaction." instead of silence. The restated-request
message matches the `[STILL IN PROGRESS` head with startsWith.

### Raw capture panel

The full record as formatted JSON, mono, scrolls in the panel. The head carries
a copy button. It copies the raw capture JSON. The Clipboard API is primary. A
temporary textarea with execCommand is the fallback. The label swaps to "Copied"
for 1.5 s, then back. A failure shows "Copy failed".

### Search

A toggle in the header opens an absolute overlay under the header, right
aligned, 420px wide, results capped at 280px with internal scroll. The overlay
carries role="dialog" and an aria-label. Focus moves to its input on open and
returns to the toggle on close. A result click pins its session, selects its
attempt, and closes the overlay. Escape closes it. The overlay adds no layout
row, so the grid keeps the space.

### Footer

Store stats on the left. The clear action sits on the right in the red token,
behind the existing confirm dialog.

## Visual system

Colors, all with hex fallbacks for old hosts:

| Token | Use |
|---|---|
| var(--ui-green, #1f8a65) | ok status dot, saved chip |
| var(--ui-red, #cf2d56) | error status dot, clear action |
| var(--ui-status-warning, #b45309) | pending status dot |
| var(--ui-blue, #0053fd) | user role chip tint |
| var(--ui-purple, #9e94d5) | assistant role chip tint |
| var(--ui-orange, #db704b) | tool role chip tint |
| var(--ui-cyan, #4c7f8c) | system role chip tint |
| var(--ui-accent) | selection border, sparkline, segment hover outline |
| var(--ui-text-tertiary, #7c7c88) | usage bar other segment |
| var(--ctxmon-sec-N, hex) | sections header bar and row ribbons, shared palette |
| var(--ctxmon-tool-N, hex) | tools header bar and row ribbons, shared palette |

Wave 13 maps the usage bar segments to these tokens. Other is the tertiary
token. The compression aux chip takes the purple tint. The summary marker chip
is cyan. The restated-request marker chip is blue. Wave 14 adds the two header
bar families: cyan steps for sections and orange steps for tools, each step a
var-with-fallback token. Wave 15 widens both families across hue, saturation,
and lightness. Wave 16 replaces the tools orange family with the categorical
wheel. Wave 17 replaces both families with one shared qualitative palette. The
ordered request bar colors segments with the same role tokens. Every sections
and tools row ribbon renders the token of its header bar segment.

The app defines every semantic token with theme-switching values. Example:
--ui-green is #1f8a65 in light and #55a583 in dark
(hermes-agent apps/desktop/src).

Contrast, WCAG ratio against the card background. The header bar rows measured
2026-12-16, the rest 2026-12-11:

| Pair | Light | Dark | Target |
|---|---|---|---|
| status dot green | 4.3 | 5.56 | 3:1 |
| status dot red | 5.04 | 4.91 | 3:1 |
| status dot warning | 5.02 | 9.86 | 3:1 |
| clear action text red | 5.04 | 4.91 | 4.5:1 |
| chip text on 14% tint | 15.05 | 9.95 | 4.5:1 |
| shared palette steps | 3.33 | 3.35 | 3:1 |

The shared palette row holds the worst case over counts 1 to 36.

Type scale:

| Step | Size | Use |
|---|---|---|
| KPI | 1.375rem, 650 | summary values |
| title | 0.8125rem, 600 | panel and page titles |
| body | 0.75rem | rows, controls |
| micro | 0.625rem, uppercase, 0.06em tracking | KPI and column labels |

Numbers use font-variant-numeric: tabular-nums. Ids, times, and JSON use the
mono stack ui-monospace, SFMono-Regular, Menlo, monospace.

Grid gap 8px. Panel head padding 6px 10px. Row padding 4px 8px.
Summary padding 10px 14px. The usage track is 6px and the header bar track
8px.

Hover keeps --chrome-action-hover. Selection adds the accent border.
:focus-visible draws a 2px accent outline on every interactive element.

## Interaction

Row click selects the attempt, as today. Panel rows expand in place, one item
per panel, remounted per attempt. Bar segment hover outlines the entered
segment and names it after a 1 s delay. Mouse leave clears the outline, the
tooltip, and the timer. The search overlay closes on result pick or
Escape. The picker pins the session, the follow link releases the pin. No
other gesture changes state.

## States and degradation

The ladder in docs/DESIGN.md holds. Additions:

| State | Band shows | Grid shows |
|---|---|---|
| no breakdown, no usage | one caption line | as today |
| session with no attempts | attempts KPI 0 | empty caption in attempts |
| capture disabled | unchanged notice | grid stays readable |
| attempt with null token estimate | growth skips the point | row drops the delta chip |

## Accessibility

Every row and control stays a real button or input. The picker trigger carries an
aria-label. The search toggle carries an aria-label and title. The overlay is
a dialog with focus moved in on open and returned on close. The sparkline is
aria-hidden next to its text label. Focus order follows visual order.

## Wave 12 verification

Measured in headless Chrome through tests/js/snapshot.mjs on 2026-12-11.
Each audit row closes against the wave 12 build.

| Row | Closure | Measured |
|---|---|---|
| C1 | Status carries color | 11 ok dots green, 1 error dot red |
| C2 | Filler deleted | 0 repeats |
| C3 | Magnitude encoded | 0 share bars, 2 header bars, 12 usage bars, 1 sparkline |
| C4 | Grid favors read surfaces | messages 1026x289, raw 509x179 |
| C5 | Search costs no layout row | overlay closed by default |
| C6 | KPI outranks labels | 1.375rem value vs 0.625rem label |
| C7 | Reason fits its row | label 204px, text 164px |
| C8 | Focus visible | outline rule in PLUGIN_CSS |
| C9 | Selection distinct | accent border plus hover fill |
| C10 | Digits tabular | font-variant-numeric rule |
| C11 | Rows fixed height | 12 rows at 54px, 0 wrapped |

## Wave 13

Operator feedback round six closed five UI notes. The changes landed in
desktop/plugin.js and the store read model. The node harness reports OK 32.

| Row | Entry |
|---|---|
| W13 audit | five operator notes on numbering, bars, copy button, compaction detail, and usage bar drove the round |
| W13 closure | all five notes closed in the wave 13 build |

## Wave 14

Three operator notes on hover tooltips and section bars closed in this wave.
The node harness reports OK 40. The C3 row above re-measured 2026-12-16
through tests/js/snapshot.mjs.

| Row | Entry |
|---|---|
| W14 audit | three operator notes on the requests bar hover, the pink share bars, and panel header bars drove the round |
| W14 closure | all three notes closed in the wave 14 build |
| W14 re-measure | C3 row now 0 share bars, 2 header bars, 12 usage bars, 1 sparkline |

## Wave 15

Three operator notes on the hue spread, row ribbons, and the request row
tooltip closed in this wave. The node harness reports OK 42.

| Row | Entry |
|---|---|
| W15 audit | three operator notes on the header bar hue spread, the row ribbons, and the request row tooltip drove the round |
| W15 closure | all three notes closed in the wave 15 build |

## Wave 16

Three operator notes on the compaction summary text, the tools palette, and
the tools bar hover closed in this wave. The node harness reports OK 46.

| Row | Entry |
|---|---|
| W16 audit | three operator notes on the compaction summary, the tools hue spread, and the tools bar hover drove the round |
| W16 closure | all three notes closed in the wave 16 build |

## Wave 17

Three operator notes on the header bar gradients, the request bar aggregation,
and the window scaling closed in this wave. The node harness reports OK 50.

| Row | Entry |
|---|---|
| W17 audit | three operator notes on the header bar gradients, the request bar aggregation, and the window scaling drove the round |
| W17 closure | all three notes closed in the wave 17 build |

## Wave 18

Operator notes on the session dropdown navigability, the dropped session
titles, and the unclear child-parent links closed in this wave. The node
harness reports OK 55.

| Row | Entry |
|---|---|
| W18 audit | three operator notes on the session dropdown navigability, the lost session titles, and the unclear child-parent links drove the round |
| W18 closure | all three notes closed in the wave 18 build |

## Wave 19

Operator review called the picker a flat list with no visible hierarchy. This
wave closed that finding. The node harness reports OK 57.

| Row | Entry |
|---|---|
| W19 audit | one operator note on the flat session list and the unclear branch and sub-agent shapes drove the round |
| W19 closure | the finding closed in the wave 19 build |

## Wave 20

The operator reported cut-off row text in the picker panel. This wave
widened and raised the panel. The node harness reports OK 57.

| Row | Entry |
|---|---|
| W20 audit | one operator note on the dropdown size and the cut-off row text drove the round |
| W20 closure | the note closed in the wave 20 build |

## Wave 21

The operator reported picker rows overrunning the panel and a faint
horizontal scrollbar at the bottom of the panel. Rows carried an explicit
full width plus an indent margin, so each indented row overshot the panel
by its margin. Rows now stretch instead. The node harness reports OK 57.

| Row | Entry |
|---|---|
| W21 audit | one operator report on row overrun and the horizontal scrollbar drove the round |
| W21 closure | the report closed in the wave 21 build |

## Wave 22

The operator flagged the child row role pill and the restated parent name as
redundant. The marker pill now reads sub-agent. This wave drops the role pill
and the restated parent name. The nesting and the group header carry the
parent identity. The node harness reports OK 57.

| Row | Entry |
|---|---|
| W22 audit | one operator note on the redundant role and parent text drove the round |
| W22 closure | the note closed in the wave 22 build |

## Constraints

The syntax floor is ES2019. Optional chaining and nullish coalescing stay out
of the source. Imports stay on react, react/jsx-runtime, and
@hermes/plugin-sdk. Styling stays self contained under .ctxmon and reads theme
variables. The page never scrolls above 1100px. Public SDK surfaces only.
tests/js/run.mjs assertions update in the same wave as the row changes.

## Non-goals

| Item | Decision |
|---|---|
| backend routes | the wave 11 set holds |
| diff view | removed in wave 10, stays out |
| tab strip | the wave 8 decision holds |
| UI settings | memory only |

## Review log

| Round | Date | Lens | Verdict | Outcome |
|---|---|---|---|---|
| 1 | 2026-12-11 | adversarial, five lenses | approve-with-fixes | 12 findings, all applied |