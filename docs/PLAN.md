# Wave 13 plan: operator UI feedback round six

**For Hermes:** implement through delegate_task dispatch. Units work in worktrees.
The orchestrator merges and pins. This file is the frozen interface between units.
No unit edits docs/DESIGN.md outside U3.

**Goal:** close five operator UI notes on top of commit 95d02b2.

**Architecture:** three units. U1 extends the store read model. U2 reshapes the
desktop UI against the frozen interfaces below. U3 lands the DESIGN.md and
UI_SPEC.md deltas with measured numbers. U1 and U2 run in parallel from the
base commit. U3 runs after both merge.

**Tech stack:** Python 3 with SQLite. Plain ESM JavaScript at the ES2019 floor.
Node harness. pytest on /usr/bin/python3. docslop prose gate.

## Operator notes (verbatim)

1. "In left panel numbered requests and timestamps don't match up. Seeing one
   where requests are labelled #13, ... #52, #53, #1, #1, #2"
2. "Pink size bars render over text, aren't clear what they're referring to.
   (Total size? System prompt size?)"
3. "In Raw capture add a copy to clipboard button"
4. "I want compactions to be more actionable. The panel just says that
   compactions occured. User wants to be able to see what was actually the
   content of the compaction. What did the agent keep, what did it throw away?
   Are requests that call a compaction clearly availble? Being able to easily
   see which requests ARE compaction instructions and which ones are new
   context immediately following a compaction would be useful. If the raw
   model response for the compaction summary is available that would be useful
   to display."
5. "On each of the requests having a visual color-coded summary of the total
   token usage for that request would be useful. Maybe with hover that shows
   the total used for system prompt, memory, tools, user/tool/assistant turns,
   etc."

Note 3 reverses the UI_SPEC non-goal "copy button". The operator request is
the authorisation.

## Session contract

| Field | Value |
|---|---|
| role | orchestrator. Inline work: gates, merges, catalog pin |
| slots | 3 total. Orchestrator plus 2 children. Max 2 concurrent children |
| base | 95d02b2, main, clean tree at plan time |
| gates | docslop docs check, docslop html check, pytest, plugins validate |
| rules | AGENTS.md binds every brief |
| register | English reports to scratch files |

Baseline measured at 95d02b2 on 2026-12-16: docslop docs reports 0 errors and
0 warnings across 7 files at 14546 tokens. docslop html checks 0 files.
pytest reports 83 passed. plugins validate passes.

## Measured ground truth

| Id | Fact | Evidence |
|---|---|---|
| F1 | Row label renders api_call_count | desktop/plugin.js:654 |
| F2 | api_call_count is a hook counter. It continues across session rotation and resets at task and loop boundaries. Aux rows always show #1. Labels are not chronological | live DB query 2026-12-16 |
| F3 | Turn rows sort by started_at ASC | context_monitor/store.py:423-434 |
| F4 | Share bars sit in the sections and tools rows | desktop/plugin.js:747, 785, CSS 130-131 |
| F5 | Sections bar = section share of prompt chars. Tools bar = share of the largest schema. Neither bar carries a label | desktop/plugin.js:724-727, 765 |
| F6 | The raw panel has no copy control | desktop/plugin.js:879-889 |
| F7 | post_compaction carries session_id, old_session_id, kind, reason, before_tokens, after_tokens, messages_removed. No content field | hermes-agent agent/compaction_events.py:240-251, module docstring line 8 |
| F8 | The live store holds 6 compactions (snapshot 2026-12-16, the DB churns under the 500-row cap). kind=summarize. reason is manual or post_tool. session_id is the new session, old_session_id the old one | live DB |
| F9 | Compression summary calls capture as aux_task='compression', 13 live rows (snapshot 2026-12-16). title_generation adds 5 | live DB |
| F10 | The compression aux prompt starts "You are a summarization agent creating a context checkpoint." | live DB row aux-15af08 |
| F11 | Committed transcripts mark compaction artifacts. The summary message carries prefix [CONTEXT COMPACTION. The restated active request carries prefix [STILL IN PROGRESS. Both carry the leading bracket | live DB session 20261211_185934_3d140c messages 6 and 8, hermes-agent agent/context_compressor.py SUMMARY_PREFIX, session_rules/turns.py:477 |
| F12 | Response text is never captured. post_api_request merges usage, status, finish_reason, ended_at, duration_ms only | context_monitor/capture.py:110-123 |
| F13 | Mean messages column is 550677 chars (snapshot 2026-12-16), max 1178459. The largest session totals 66857917 payload chars over 119 rows (messages plus system_prompt plus tools). Per-poll server-side breakdown math cannot run | live DB size stats |
| F14 | Section labels: identity, project context, skills index, memory, user profile, runtime environment, unclassified | context_monitor/sections.py:13-55 (MARKERS tuple plus classify) |
| F15 | The plugin process injects the writer connection. Web readers open by db_path only | __init__.py:53-56, dashboard/plugin_api.py:163-180 |

## Frozen interfaces

U1 produces, U2 consumes. A unit that needs a change returns it to the
orchestrator. The orchestrator re-freezes before dispatch.

### Turn row additions

Rows of GET /sessions/{sid}/turns gain three fields:

```json
{
  "aux_task": null,
  "usage": {"prompt_tokens": 4321, "output_tokens": 120},
  "breakdown": {
    "system_chars": 20816, "memory_chars": 2400, "prompt_other_chars": 18416,
    "tools_chars": 1480, "user_chars": 900, "assistant_chars": 1200,
    "tool_chars": 4000, "other_chars": 0
  }
}
```

| Field | Type | Rule |
|---|---|---|
| aux_task | str or null | requests.aux_task, added to the SELECT |
| usage | dict or null | parsed from the requests.usage JSON column. Host-defined shape. Only prompt_tokens is load-bearing |
| breakdown | dict or null | derived column requests.breakdown, added by U1 |
| breakdown.system_chars | int | len(system_prompt) |
| breakdown.memory_chars | int | sum of end minus start for sections labeled memory or user profile |
| breakdown.prompt_other_chars | int | system_chars minus memory_chars |
| breakdown.tools_chars | int | len(json.dumps(tools)) |
| breakdown.user_chars | int | content chars of messages with role user |
| breakdown.assistant_chars | int | content chars of messages with role assistant |
| breakdown.tool_chars | int | content chars of messages with role tool |
| breakdown.other_chars | int | content chars of all remaining roles |

Content chars count len of a string. List or dict content counts
len(json.dumps(value)). The UI message counter uses the same rule today
(desktop/plugin.js:700-705).

Rows stored before wave 13 carry breakdown null. A writer-only one-shot
backfill fills them at the next plugin load (U1 task 2). The UI shows totals
only for those rows until the backfill lands.

### Compaction link additions

Rows of GET /sessions/{sid}/compactions gain three link objects. Each link is
`{api_request_id, session_id, index}` or null.

| Link | Query rule |
|---|---|
| before | last request with aux_task null and started_at <= compaction.at |
| after | first request with aux_task null and started_at >= compaction.at |
| compression | last request with aux_task='compression' and started_at <= compaction.at |

All three queries search both session ids of the compaction plus the empty
session id. The empty id qualifies because live compression rows carry it.
index = 1-based position of the request inside its own session, over all
requests of that session ordered by started_at ASC, aux rows included. The
numbering rule below uses the same order, so labels and links agree. The
after link is null when the new session id carries no request rows, which
the live store shows for many compactions. U2 draws a null after link as
plain text.

### Numbering rule (U2)

The row label #N is the 1-based position in the turns list the backend
returns. That list is already sorted by started_at ASC. api_call_count stops
rendering. Compaction link labels use the index field of the link objects.

### Compaction markers (U2, best effort)

| Marker | Prefix on message content | Meaning |
|---|---|---|
| summary | [CONTEXT COMPACTION | the committed summary message, the kept record |
| restated request | [STILL IN PROGRESS | the active request restated after the boundary |

Match with startsWith on the bracketed head. The bracket is part of the
prefix; a match without it hits zero rows. Markers are version tolerant. A
missing marker falls back to the kept and discarded diff lists. A row never
fails on markers.

### Copy button (U2)

The RawPanel head button copies `JSON.stringify(detail, null, 2)`.
navigator.clipboard.writeText runs first. A temporary textarea with
execCommand is the fallback. Button text swaps to "Copied" for 1.5 s, then
back. A failure shows "Copy failed".

### Usage bar (U2)

One stacked bar per attempt row. Segment order and colors:

| Segment | Token |
|---|---|
| prompt (system minus memory) | var(--ui-cyan, #4c7f8c) |
| tools | var(--ui-orange, #db704b) |
| user | var(--ui-blue, #0053fd) |
| assistant | var(--ui-purple, #9e94d5) |
| tool results | var(--ui-orange, #db704b) |
| other | var(--ui-text-tertiary, #7c7c88) |

Segment widths are estTokens shares, chars over 4 (desktop/plugin.js:170-172).
Memory folds into the prompt segment for color. The hover title lists
per-category estimated tokens, the memory split of the prompt, and the
provider-exact prompt_tokens when usage carries it. Rows with breakdown null
draw no bar. Hover shows the facts the row already carries.

### Bar clarity (U2)

The sections bar carries title "N% of system prompt chars" plus a visible
"N%" label beside it. The tools bar carries title "N% of the largest schema"
plus the visible label. Bar geometry stays flex-none. Text and bar keep
separate flex slots. The orchestrator verifies the render in the snapshot.

## Units

### U1: store read model

| Field | Value |
|---|---|
| worktree | worktrees/u1, branch feat/w13-store |
| scope | context_monitor/store.py, context_monitor/capture.py, tests/test_store.py, tests/test_capture.py, tests/test_api.py |
| forbidden | desktop/, dashboard/, docs/, plugin.yaml |

Tasks, each a full TDD cycle: failing test, verify fail, implement, verify pass.

| # | Task | Detail |
|---|---|---|
| 1 | breakdown column | Add to REQUEST_COLUMNS. Compute at insert. init() migrates old databases: check PRAGMA table_info(requests), ALTER TABLE ADD COLUMN breakdown TEXT only when the column is absent, catch only the duplicate-column OperationalError. Gate migration on the injected connection so the backend reader never writes |
| 2 | writer-only backfill | Store.backfill_breakdown() derives and writes breakdown for rows where it is null. Guard on the injected connection (self._connection is not None) so only the plugin path backfills. Log duration. CaptureSink calls it once at worker start |
| 3 | turn rows | list_turns SELECT gains aux_task. Rows gain parsed usage and parsed breakdown. Null stays null |
| 4 | compaction links | list_compactions gains before, after, compression link objects per the frozen rule, each with the per-session index |
| 5 | tests | Migration from the pre-wave-13 schema. Breakdown math with list content and unknown roles. Turn row fields. Links for a rotation pair and the empty-id compression row. Backfill idempotent |

The gate runs `/usr/bin/python3 -m pytest tests -q`. Baseline 83 passed.
The report carries the new count.

### U2: desktop UI

| Field | Value |
|---|---|
| worktree | worktrees/u2, branch feat/w13-ui |
| scope | desktop/plugin.js, tests/js/run.mjs, tests/js/snapshot.mjs |
| forbidden | context_monitor/, dashboard/, docs/, tests/test_*.py |

| # | Task | Detail |
|---|---|---|
| 1 | numbering | Chronological #N per the numbering rule. Drop the api_call_count render |
| 2 | aux chip | Sub-line chip naming aux_task. The compression chip gets its own class |
| 3 | usage bar | Stacked bar and hover breakdown per the frozen interface. Null breakdown degrades to totals |
| 4 | bar clarity | Tooltips and visible percent on the sections and tools bars |
| 5 | copy button | Per the frozen interface |
| 6 | compaction detail | Link row with before, after, compression labels. A null after link draws as plain text. Click pins the linked session and selects the request. Expand shows the summary message text, kept and discarded diff counts with expandable lists, and the compression link. One row open at a time |
| 7 | harness | run.mjs assertions update in the same wave. New checks: numbering, aux chip, usage bar helper, compaction diff helper, copy button presence |
| 8 | snapshot | Canned turns carry aux_task, usage, breakdown. The compaction fixture carries links |

The kept and discarded diff is client-side. Fetch both linked request records
and compare messages by JSON content. Kept = messages in after missing from
before. Discarded = messages in before missing from after.

The gate runs `/usr/bin/python3 -m pytest tests -q`, which carries the
harness check. Also run `node tests/js/run.mjs` and expect `OK n`.

plugin.js is 1288 lines, the context ceiling for this unit. Read ranges of
120 lines or fewer and patch block by block. One file open at a time.

### U3: docs deltas

| Field | Value |
|---|---|
| worktree | worktrees/u3, branch docs/w13-docs, cut from the main tip after 13A merges |
| scope | docs/DESIGN.md, docs/UI_SPEC.md, docslop.toml, README.md |
| forbidden | code files |

| # | Task | Detail |
|---|---|---|
| 1 | DESIGN delta | Dated section "Delta 2026-12-16, wave 13": numbering rule, aux chip, bar clarity, copy button, compaction actionability and data limits, write-time breakdown and backfill, commit granularity note |
| 2 | UI_SPEC update | Attempts row, usage bar, bar tooltips, raw copy button, compaction detail, visual system additions. Copy button leaves the non-goals table. Add wave 13 audit and closure rows |
| 3 | budgets | docslop docs budget --write for changed files. Raise a row in the same commit that grows a file |
| 4 | README | Feature lines for the copy button and token breakdown only where README enumerates features today |

The gate runs `docslop docs check --fail-on error && docslop html check
--fail-on error`.

Prose follows docs/WRITING.md. No em or en dashes. Marker references name
the prefix without the dash.

## Waves and merge order

| Wave | Children | Base | Merge |
|---|---|---|---|
| 13A | u1 and u2, parallel, 2 slots | 95d02b2 | u1 merges first. Rebase u2 onto main, scopes disjoint, then fast-forward. Gate per merge |
| 13B | u3 | main tip after 13A | Fast-forward merge, then gate |
| pin | orchestrator inline | wave 13 tip | Catalog commit "pin catalog entry to wave 13 sha" |

Each unit commit names its wave part and pastes gate output in the body
(AGENTS.md). Repo history is linear with no merge commits. The rebase in 13A
keeps that shape.

## Risks and reserved decisions

| Item | Status |
|---|---|
| Legacy rows lack breakdown until the one-shot backfill runs | Documented degrade: totals only until the next plugin load |
| Compaction markers drift across hermes versions | Bracketed prefix match on the marker heads, diff fallback |
| Response text is never captured by plugin storage (F12) | The post_auxiliary_call hook carries the assistant content, but the plugin does not store it. The committed summary message holds the full summary inline (measured 51756 chars), so the UI shows it, labeled as the committed record |
| Tools and tool-result segments share orange | Tooltips disambiguate. Operator may revisit after review |
| Backfill parses up to ~300 MB once on the writer thread | Log duration at the first live run. F13 bounds the cost |
| execCommand fallback is deprecated | Clipboard API is primary. Fallback serves old hosts |

## Review log

| Round | Date | Lenses | Verdict | Outcome |
|---|---|---|---|---|
| 1 | 2026-12-16 | facts, buildability | approve-with-fixes, 1 MAJOR 8 MINOR | All findings applied in place. M1 bracketed prefixes reproduced against the live DB and host source |