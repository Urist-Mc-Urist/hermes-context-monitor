# Context Monitor Design

Context Monitor shows exactly what Hermes sends to the model on every turn.
The desktop app reports token estimates per category today. It does not show
the content behind those numbers. This plugin captures every provider request
across the main loop, retries, auxiliary calls, and child agents, stores it
on the local machine, and renders the full payload in a native desktop view.

The deliverable is one plugin package with two halves: a Python capture
backend and a Desktop UI half. It changes no core code and makes no network
calls.

## Problem

The built-in context gauge reports token counts for eight categories:
`system_prompt`, `tool_definitions`, `rules`, `skills`, `mcp`,
`subagent_definitions`, `memory`, `conversation`
(`agent/context_breakdown.py:38-47`). A user who asks what exactly sits in
the system prompt, or which tools carry which schemas, gets no answer inside
the app.

Sources that already exist and why each one fails to answer the question:

| Source | Holds | Why it does not answer |
|---|---|---|
| `session.context_breakdown` RPC | Category token estimates, context-file manifest, cache window | Numbers only, no content |
| `~/.hermes/sessions/*.jsonl` transcripts | Rescue divert written when state.db is replaced under a live process | Conversation messages only, no per-attempt system prompt, no tool schemas |
| `~/.hermes/sessions/request_dump_*.json` | Full request bodies | Written on retry exhaustion, a non-retryable client error, or `HERMES_DUMP_REQUESTS`. Carries a masked Authorization header, run through redact_structured before writing. Offers no query surface |

The primary transcript store is `state.db` (SQLite). Dump trigger sites:
`agent/turn_recovery.py:1029,1262` and `agent/turn_api_request.py:213-214`.

## Ground truth

Facts measured against the local hermes-agent checkout, v1.0.0, commit
2e0157dd9307. Paths are repo-relative. Every citation was re-verified in the
round 1 and round 2 reviews, 2026-12-09. A future Hermes release can move any
line. The release pin re-verifies before it ships.

| Fact | Evidence |
|---|---|
| `pre_api_request` fires before every main-loop provider attempt, carrying raw `request_messages`, `system_prompt`, `conversation_history`, counts, and correlation ids | `agent/turn_api_request.py:71-110` |
| Auxiliary attempts divert earlier through `begin_loop_aux_attempt` and report through the auxiliary hooks | `agent/turn_api_request.py:71-72`, `agent/auxiliary_hooks.py:283-297` |
| Raw `request_messages` and `system_prompt` hook fields are uncapped passthroughs and skip the key-redaction sanitizer | `agent/turn_api_request.py:81-82,100-101`, `agent/api_request_hooks.py:59-64,134-140` |
| The sanitized `request` body covers the full provider payload minus `timeout` and `http_client`, and is the only field the sanitizer touches | `agent/api_request_hooks.py:134-140` |
| Sanitizer caps: 50,000 chars default via `HERMES_PLUGIN_PAYLOAD_MAX_CHARS`, strings 8,000 then 1,000, sequences 200 then 50, sensitive dict keys redacted in the sanitized body only | `agent/api_request_hooks.py:15,52-57,59-64,67-70,95,117-132` |
| `post_api_request` carries provider-exact `usage`, `finish_reason`, `api_duration` | `website/docs/developer-guide/observer-hooks.md:152-159` |
| `api_request_error` carries status, retry fields, an error dict, and the failed request | `observer-hooks.md:161-169` |
| Auxiliary calls report through `pre_auxiliary_call` and `post_auxiliary_call` with `aux_task` | `observer-hooks.md:140-141` |
| `subagent_start` and `subagent_stop` carry parent and child session, turn, and subagent ids | `observer-hooks.md:277-293` |
| `post_compaction` fires once per committed compaction with session id, kind, reason, before/after tokens, and messages removed | `agent/compaction_events.py:240-247`, `hermes_cli/plugins.py:216` |
| Hook callbacks are fail-open. Payload construction runs when a plugin or a first-party observer registers the hooks | `observer-hooks.md:54-56,316-319`, `hermes_cli/observability/relay_shared_metrics.py:1502-1509` |
| Callbacks register via `ctx.register_hook(hook_name, callback)` and must accept `**kwargs`; doctor errors otherwise | `hermes_cli/plugins_context.py:835-840`, `hermes_cli/plugin_dev.py:333-339,475-477` |
| plugin.yaml requires `name`, `version`, `description`. Validate fails on a registered hook absent from `provides_hooks` | `hermes_cli/plugin_validate.py:105-117,539-551` |
| `session.context_breakdown` returns categories, context files, and the cache window | `tui_gateway/contracts/sessions.py:565-585` |
| The desktop gauge renders that breakdown today | `apps/desktop/src/app/shell/context-usage-panel.tsx:27-43` |
| The system prompt assembles in three tiers: stable, context, volatile | `website/docs/developer-guide/prompt-assembly.md:29-35` |
| System prompt placement varies by provider: `system`, `developer`, `instructions`, or `messages[0]` | `agent/conversation_loop.py:511-523` |

## Data source decision

Capture runs through the observer hooks. Four reasons carry the choice.

1. Public seam. Hooks are the documented telemetry contract. Catalog rule 9
   forbids runtime overrides of core code, so patching the provider client is
   out.
2. Exactness. `request_messages` and `system_prompt` arrive raw and uncapped.
   The sanitized body adds the tools array and the full kwargs.
3. Coverage. Every attempt fires hooks: main loop, retries, fallbacks,
   auxiliary calls, and child agents.
4. Cost control. Payload construction runs only while a plugin or a
   first-party observer registers the hooks. A disabled plugin stays off the
   hot path.

The breakdown RPC stays as a complement. It gives live category numbers for
the focused session without capture, so the page is useful before the first
record lands.

## Architecture

### Package layout

```text
hermes-context-monitor/
├── plugin.yaml              # manifest: name, version, description,
│                            #   requires_hermes, config_schema, provides_hooks
├── __init__.py              # register(ctx): hooks, storage wiring, shutdown
├── context_monitor/
│   ├── __init__.py          # makes the subpackage importable
│   ├── capture.py           # hook callbacks: build records, enqueue
│   ├── store.py             # SQLite ring, pruning, queries
│   ├── sections.py          # system prompt section classification
│   ├── redact.py            # pattern redaction over stored content
│   └── config.py            # defaults, config_schema binding
├── dashboard/
│   ├── manifest.json        # dashboard manifest: name, label, icon, version, tab, api
│   └── plugin_api.py        # FastAPI router: REST reads, socket push
├── desktop/
│   └── plugin.js            # Desktop UI half, plain ESM
├── tests/
├── docs/
└── catalog/
    └── context-monitor.yaml # prepared catalog entry, submission artifact
```

plugin.yaml lands in wave 1, because doctor reads the manifest. Wave 4's
manifest item is `dashboard/manifest.json` plus the catalog entry.

### Import mechanism

Measured, resolved. The loader builds the plugin module with
`spec_from_file_location` and `submodule_search_locations` pointing at the
plugin dir (`hermes_cli/plugins_loader.py:918-920`). So `__init__.py` uses
relative imports: `from .context_monitor import capture`.

The dashboard backend imports standalone through `import_user_code`
(`hermes_cli/plugin_isolation.py:260`), outside the package. Absolute imports
of the subpackage therefore fail inside `plugin_api.py`. It loads sibling
modules by path with a `_load_sibling` helper, the pattern
hermes-mobile-app-connector uses (`dashboard/plugin_api.py:12-16`).

### Capture pipeline

```text
agent thread:  pre_api_request -> record dict -> bounded queue put
worker thread: queue -> store write (SQLite) -> socket broadcast
```

- `register(ctx)` calls `ctx.register_hook(hook_name, callback)` for each
  hook. Every callback is `def cb(**kwargs)`; doctor errors on a callback
  without it (`hermes_cli/plugin_dev.py:475-477`).
- `provides_hooks` in plugin.yaml lists every registered hook:
  `pre_api_request`, `post_api_request`, `api_request_error`,
  `pre_auxiliary_call`, `post_auxiliary_call`, `subagent_start`,
  `subagent_stop`. Validate fails on a hook registered but undeclared.
  Superseded by the wave 10 delta below: `post_compaction` is added.
- A record carries every hook field plus derived section classification,
  computed once at write time.
- The queue is bounded. Overflow drops the oldest pending record and logs
  once. SQLite stays the durable path.
- Every callback is wrapped in try/except, per the fail-open hook contract.
- `post_api_request` merges usage into the open record keyed by
  `api_request_id`.
- `api_request_error` marks the record failed with status and reason.
- Auxiliary attempts carry `aux_task` and stay out of the main timeline by
  default. A filter shows them on demand.
- Subagent hooks link child records to the parent turn through
  `parent_session_id` and `child_session_id`.

### Storage

- SQLite in the plugin data dir via `plugin_db()`
  (`plugins/plugin_storage.py`). The dir survives `hermes plugins update` and
  follows the active profile. Re-resolve the connection after a profile
  switch. A deleted or renamed profile raises FileNotFoundError.
- Tables: `requests` for identity, counts, timing, outcome, and the payload
  blob; `sessions` as a derived index; an FTS5 index on message content.
- Indexes: `api_request_id` unique for record reads, `(session_id, turn_id)`
  for the turn list. The sessions index and FTS5 index serve the session list
  and search.
- The bundled build measured FTS5 available, sqlite 3.53.1. A LIKE fallback
  guards non-bundled builds.
- Retention prunes on write. Defaults keep 500 requests or 7 days, whichever
  binds first. `max_total_bytes` caps stored payload bytes at 500 MiB,
  pruned oldest-first. One request stores at most 1 MiB. Larger payloads
  store truncated with a `truncated` flag.
- The cap reserves room for the sections column on every path. Two corners
  stay documented instead of fixed: a cap smaller than the sections column
  itself stores above the cap, and a cap below the empty-payload floor
  stores at the floor. The count and total caps bound both.
- The FTS index duplicates message text, and WAL adds transient files. Total
  disk use can exceed the payload cap by the index share.
- WAL mode, `busy_timeout` 5000 ms. One writer thread in the agent process.
  Readers use short-lived connections in the web server process.

### Backend API

`dashboard/plugin_api.py` exposes an APIRouter mounted at
`/api/plugins/hermes-context-monitor`. The dashboard scanner mounts a backend
only when `dashboard/manifest.json` declares an `api` field
(`hermes_cli/web_server_dashboard.py:621,657`). The mount also requires the
plugin on the `plugins.enabled` allow-list. The manifest carries name, label,
icon, version, tab, and api. Tab is an object `{path, position}`. Description
and slots are optional. This plugin is api-only: the dashboard web UI stays
unbuilt, and entry and css stay unset
(`hermes_cli/web_server_dashboard.py:607-645`). The desktop UI half carries
the interface.

| Route | Method | Purpose |
|---|---|---|
| `/health` | GET | Capture status, counts, retention, schema version |
| `/sessions` | GET | Session list with counts and last activity |
| `/sessions/{sid}/turns` | GET | Turn list for one session |
| `/requests/{rid}` | GET | Full record: sections, tools, messages, usage |
| `/diff` | GET | Two request ids: message and prompt changes |
| `/search` | GET | Query across stored content within retention |
| `/events` | websocket | `@router.websocket` pushes on new capture, polling as fallback |
| `/clear` | POST | Wipe stored data behind a confirmation header and a UI dialog |

Superseded by the wave 10 delta below: `/diff` is removed and
`/sessions/{sid}/compactions` is added.

Reads are read-only. The only write paths are capture itself and explicit
clear. The `/clear` route requires a confirmation: a custom header, or a JSON
body field `{"confirm": "wipe"}`. The desktop bridge carries no header field,
so the body form is what the UI sends. Direct HTTP clients can still use the
header, which forces a CORS preflight the trusted-origin middleware refuses
for cross-origin. The UI adds a confirmation dialog before sending.

Profile scoping follows the hermes-memory-ui pattern: a try/except import of
`_config_profile_scope` that fails closed with HTTP 501 on an explicit profile
request when the helper is absent. The name is private and off the public API
allow-list, so `hermes plugins validate` warns on the import without failing.

### Desktop UI

Contributions:

- A `ROUTES_AREA` page at `/context-monitor`, with a sidebar nav row and a
  palette command.
- A `STATUSBAR_AREAS.right` chip showing the context percent from
  `host.state.focusedUsage`. Clicking it navigates to the page.
- The page follows `host.state.focusedSessionId` and
  `focusedStoredSessionId`.

Views are tabs inside the page:

1. Timeline. Turns of the focused session, each expandable into its attempts.
2. Sections. The classified system prompt with char counts and estimated
   tokens per section, expandable raw text.
3. Tools. A table of name, description size, parameter count, with
   expandable schema JSON.
4. Messages. A role-ordered list with sizes and tool-call counts, expandable
   content.
5. Raw. The full stored payload as formatted JSON.
6. Diff. Compare two attempts: added, removed, changed messages, and a system
   prompt change note with cache impact.
7. Search. Query across retained content.

Superseded by the wave 8 delta below: the page is a single scroll, no tabs.

Data access uses `ctx.rest` with the app's React Query client. A
`refetchInterval` of 5s applies while the focused session is busy, 30s
otherwise. `ctx.socket` push invalidates the focused view on capture. The
socket is a no-op on OAuth remotes. Polling remains the floor.
The page also calls `host.request('session.context_breakdown')`
for live category numbers and the cache window.

Degradation ladder:

| State | What the page shows |
|---|---|
| Backend enabled, captures present | Full views |
| Backend enabled, first run, capture on | Breakdown numbers plus a first-run notice naming what is stored |
| Backend enabled, capture disabled | Notice naming `capture_enabled` with the settings path |
| Backend enabled, store error | Notice, no crash |
| Backend disabled | Notice naming the disabled half with an enable action |
| Remote gateway without the backend route | Breakdown numbers plus a notice |
| Plugin host without websockets | Backend routes answer, the socket returns HTTP 501, polling carries the page |

Every notice names the settings path or carries an action. The enable action
toggles the plugin half through the settings page.

## Data model

One request record holds these field groups.

| Group | Fields |
|---|---|
| Identity | session_id, task_id, turn_id, api_request_id, api_call_count, retry_count, platform, model, provider, base_url, api_mode |
| Counts | message_count, tool_count, approx_input_tokens, request_char_count, max_tokens |
| Timing | started_at, ended_at, duration_ms |
| Outcome | status, finish_reason, usage, error |
| Payload | system_prompt, messages, tools, body |
| Derived | sections, per-item sizes, truncated flag |
| Links | parent and child session, turn, and subagent ids from subagent hooks, aux_task |

`turn_id` groups the attempts of one user turn. `api_call_count` orders them.
Retries share a turn.

## Section classification

The system prompt assembles in known tiers with known markers. The classifier
scans the marker table in order and assigns spans to labeled sections.
Anything unmatched lands in `unclassified`. The raw view is always available
as the source of truth.

Initial marker table, a code constant:

| Section | Marker |
|---|---|
| identity | Leading block before the first known marker, SOUL.md or the default identity |
| project context | `# Project Context` (`agent/prompt_builder.py:1805`) |
| skills index | `<available_skills>` block (`agent/prompt_builder.py:1349`) |
| memory | `MEMORY (your personal notes)` between `═` separators (`tools/memory_tool_store.py:22-23,677-683`), plus memory-provider context markers |
| user profile | `USER PROFILE (who the user is)` between `═` separators (same source) |
| runtime environment | `# Hermes runtime environment` (`agent/prompt_builder.py:1040`) |

Classification is best-effort and version-tolerant. Markers live in a table.
An unknown prompt degrades to one `unclassified` block plus the raw view. A
marker change in a Hermes release never breaks capture, only labeling.

## Token accounting

Three tiers, each labeled.

| Tier | Source | Display |
|---|---|---|
| Provider-exact | `usage.prompt_tokens` from `post_api_request` | Plain number |
| Host estimate | `approx_input_tokens` from the pre hook | `~` prefix |
| Local estimate | chars/4 heuristic per section, tool, message | `~` prefix, labeled estimated |

A number never displays as exact unless it comes from the provider usage.
The breakdown RPC `context_estimated` flag governs the category numbers.

## Live updates

The backend declares `/events` with `@router.websocket` on the plugin
APIRouter, the kanban pattern (`plugins/kanban/dashboard/plugin_api.py:1805`).
The handler tails the store and broadcasts to each socket when a capture
lands. The desktop invalidates the focused session queries on the event.
Polling stays the floor. `ctx.socket` goes silent on OAuth remotes, and
hosts without websockets return HTTP 501. No polling runs while the page is
hidden. Queries suspend on unmount.

## Session mapping

The hook `session_id` is the agent session identity. The agent mints ids
matching `^\d{8}_\d{6}_<hex>`. Derived shapes exist: `cron_`, `bg_`, `room_`,
`api_`, `run_`, plain uuid4 (`session_rules/session_ids.py`). The desktop
tracks a runtime id and a stored id. The backend matches in this order:

1. Exact match on `session_id`.
2. Exact match on `focusedStoredSessionId`.
3. Suffix match on the last id segment.
4. Fallback: the session browser lists captured sessions.

The fallback session browser shows id, request count, and last activity from
`/sessions`, groups child sessions under the parent turn via the Links group,
and labels unrecognized sessions by id shape. The browser shows metadata
only, so recognition stays on metadata.

Wave 5 measures three facts on a live session: (a)
`focusedStoredSessionId` equals the hook `session_id` for a main session;
(b) how child and delegated session ids surface in the desktop state;
(c) whether suffix matching works for derived id shapes (`bg_`, `cron_`).
The UI always keeps the session browser reachable as the fallback.

## Privacy and security

- Local only. No network calls, no telemetry, no third-party services.
- Hook key redaction covers sensitive dict keys in the sanitized `request`
  body only. Raw `request_messages` and `system_prompt` arrive unredacted.
- The plugin pattern pass covers stored message, system prompt, tool, body,
  and provider error text, and runs before the write. The base_url column
  drops userinfo credentials at insert. Message content arrives as a string
  or as a list of parts. The pass reaches both shapes. A value under a
  credential-shaped key is redacted even when it matches no pattern.
- Header material, including `extra_headers`, is stripped before storage.
- Retention caps bound stored payload bytes. The FTS index and WAL can add an
  uncounted share. Under defaults the count cap binds first, and the total
  cap backstops a raised count cap.
- Clear is a user gesture in the UI and on the settings page, behind a
  confirmation dialog.
- Enabling the plugin is the consent step. The first page open with capture
  enabled shows a first-run notice naming what is stored, with the clear
  gesture.
- The catalog disclosure states: reads and stores conversation content,
  system prompts, tool schemas, model and provider metadata, provider error
  text, and session ids locally, no external services, no credentials, no
  shell, no self-updater.

## Performance

- Payload construction runs only while a plugin or a first-party observer
  registers the hooks. A disabled plugin stays off the hot path.
- Capture cost per attempt: one record dict, one queue put, one SQLite write
  off the agent thread.
- Section classification runs once per record at write time. The UI reads
  precomputed spans.
- Wave 1 measures the capture callback's agent-thread cost as a pytest
  microbenchmark of the record dict plus queue put. Target: under 5 ms.
- Wave 5 measures the same path against a live agent.

## Failure modes

| Failure | Behavior |
|---|---|
| Hook callback raises | Caught, logged once, agent loop unaffected |
| Payload over the size cap | Stored truncated with a flag, env var raises the cap |
| Gateway restart | In-memory ring lost, SQLite history intact |
| Plugin disabled | No capture, desktop half shows breakdown numbers plus a notice |
| Backend unreachable | Page shows breakdown numbers plus a notice, no crash |
| Profile helper absent | HTTP 501 on explicit profile requests, current profile works |
| Profile switch mid-write | In-flight record completes on the resolved connection. Post-switch enqueues re-resolve before write. Records for the prior profile stay in that profile's DB |
| Store lock contention | Bounded retry within `busy_timeout`, then drop with a log, agent loop unaffected |
| Concurrent sessions | Records keyed by session_id, one writer thread serializes |
| Disk full | Write failure logged, record dropped, loop unaffected |

## Configuration

`config_schema` keys, all non-secret. Flat leaf names under
`plugins.entries.<id>.settings`, matching plugin.yaml and the Desktop
settings form (`website/docs/developer-guide/plugins/index.md:809`):

| Key | Default | Meaning |
|---|---|---|
| `capture_enabled` | true | Register hooks and store records |
| `retention_requests` | 500 | Max stored requests |
| `retention_days` | 7 | Max record age in days |
| `max_request_bytes` | 1048576 | Per-request payload cap |
| `max_total_bytes` | 524288000 | Total stored payload bytes cap, 500 MiB |
| `redact_enabled` | true | Pattern redaction pass |
| `refetch_busy_ms` | 5000 | Busy poll floor |

`requires_env`: none. No credentials of any kind. Capture defaults on, and
enabling the plugin is the consent step; the first-run notice names what is
stored.

## Testing

| Layer | Method |
|---|---|
| Classifier | pytest: marker table, unknown prompts, empty prompt, reordered sections |
| Store | pytest: write, read, prune, FTS fallback, size cap, total cap, concurrency |
| Capture | pytest: fake hook payloads, fail-open on raise, queue overflow, usage merge |
| Capture latency | pytest microbenchmark of the agent-thread callback cost, 5 ms threshold |
| API | pytest: router handlers with the FastAPI stub pattern, profile scope, websocket route |
| Plugin load | `hermes plugins doctor <path>` with a temp HERMES_HOME |
| Desktop JS | Node harness: node_modules stub tree with real stub files for `@hermes/plugin-sdk`, `react`, `react/jsx-runtime`, import plugin.js as `.mjs`, assert contributions and shallow render |
| Admission | `hermes plugins validate <path> --install-deps` |
| Live | Enable on this machine, trigger turns, read the plugin DB, check gateway logs |

The stubs are real files so the harness does not rely on package.json
`exports`. plugin.js stays on the ES2019 syntax floor. Optional chaining,
nullish coalescing, and top-level await stay out. The stubbed react
exercises shallow render only.

Tests use temp directories and fake payloads. A test never reads a live
session database.

## Marketplace packaging

- Catalog entry `catalog/context-monitor.yaml`: name, description carrying
  the disclosure line from Privacy and security, repo URL, pinned 40-hex sha,
  category `desktop`, tier community, capabilities block,
  `requires_hermes: ">=1.0.0"` (SemVer floor, the tested release is v1.0.0;
  rule 14 forbids CalVer dates and a floor newer than the current release),
  version label. The same floor goes in plugin.yaml, because older Hermes
  enforces only the plugin.yaml copy.
- Submission is a PR adding the entry file to `plugin-catalog/` in
  NousResearch/hermes-agent. A maintainer merges after CI runs
  `hermes plugins validate` at the pin.
- The README carries the disclosure lines.
- No self-updater. Updates reach users only through SHA-bump PRs.

The capabilities block declares the registered hooks and nothing else: no
tools, no middleware, no env vars. Rule 6 fails the entry when declarations
drift from reality, so the block is generated from the same source that
registers the hooks.

## Review log

| Round | Date | Lenses | Verdict | Outcome |
|---|---|---|---|---|
| 1 | 2026-12-09 | facts and seams; implementability | approve-with-fixes | 3 MAJOR, 11 MINOR, 5 NIT, all applied |
| 2 | 2026-12-09 | security/privacy/UX; implementation readiness | approve-with-fixes | 3 MAJOR, 14 MINOR, 2 NIT, all applied |
| 3 | 2026-12-09 | shipped-tree code/security; docs/submission readiness | fix-first | 2 MAJOR, 8 MINOR, 2 NIT, all applied |
| 4 | 2026-12-09 | wave 6 verification; regression hunt | ship | 1 MINOR, 4 NIT, all applied |

Delta 2026-12-09, wave 2: the Configuration table now lists the flat leaf
keys that plugin.yaml and the round 2 decision settled on. The first draft
carried dotted paths. No other direction change.

Delta 2026-12-09, wave 3: `/clear` accepts a JSON body confirmation in
addition to the header. The desktop bridge's `PluginRestOptions` carries no
header field, so the header alone is unreachable from the UI. The header stays
for direct HTTP clients. The wave 3 SDK read also surfaced a note for wave 5:
the host bridge buffers API streams, so the `/events` socket may not push
through the forwarding path. Polling remains the floor either way.

Delta 2026-12-09, wave 3, second item: the Tools view drops the toolset
column. The captured tool payload carries name, description, and parameters
only; no toolset field exists in the hook data. The view shows name,
description size, parameter count, and the expandable schema.

Delta 2026-12-09, final review: the shipped-tree review found storage
defects against this document, all fixed in wave 6. The pattern pass now
reaches the stored body column and list-shaped message content. Header
material is stripped from the body before the write. The per-request cap
trims the oldest messages instead of stopping at the prompt, and all caps
measure UTF-8 bytes. A retry re-fires the hook with the same id, so the FTS
index deletes the old row before each insert. The LIKE fallback escapes
wildcards and covers the tools column. The pattern table gains github_pat_,
Slack, Google, JWT, and PEM shapes. The busy poll floor is wired: /health
exposes refetch_busy_ms and the page reads it. The Diff tab clears its
selection on session switch, and the clear gesture surfaces failures. The
marker table drops the platform hints row the classifier never emits and is
documented as a code constant.

Delta 2026-12-09, round 4: the verification review confirmed all wave 6
fixes closed and found one storage gap and four nits, all applied in wave 7.
The per-request cap now reserves room for the sections column on every
early-return path, so the sections text duplication cannot push stored bytes
past the cap. Search dedupes FTS ids, so duplicate rows left by a pre-fix
install do not inflate result counts. The pattern pass reaches tuples. The
CJK cap test gained a byte-exact bound that character counting would miss.
Two corners stay documented instead of fixed: a cap smaller than the sections
column stores above the cap, and a cap below the empty-payload floor stores
at the floor.

Delta 2026-12-09, wave 8: operator UI feedback reshaped the desktop page, and
this delta overrides the tab list and the session-browser fallback above. The
page is a single scroll. The seven tabs are gone. Sections stack as
collapsible blocks: attempts, system prompt sections, tools sent, messages,
the diff between attempts, the raw capture, and search. The header keeps the
right edge clear because the window controls sit there. The page opens on the
last active captured session. Picking a session from the header selector pins
it, and a "Follow last active" link releases the pin. Session selection shows
the conversation title when the host exposes one through
`host.listPersistedSessions`, with the session id as the secondary label. A
"Sent to the model" row answers what is sent: tool count with the first three
names, message count, prompt size, and the host token estimate. The live strip
is one line naming the focused session it describes, and its categories
collapse. Hover styling applies only to clickable rows.

Superseded by the wave 9 delta below: the live strip has no categories
dropdown.

Delta 2026-12-09, wave 9: operator feedback round two refined the same page.
The live strip is one flat panel. Its categories dropdown is gone. Category
numbers stay in the sections block. Selects carry explicit theme colors. The
desktop shell pins color-scheme to light, so native select popups do not
follow the app dark theme. The attempts list is flat: each row carries time,
call number, model, status, tool and message counts, and duration. Clicking a
row selects the attempt, and the summary row names it. The nested turn groups
are gone. `list_turns` returns `message_count` and `tool_count` so rows can
show both. On wide monitors the content column caps at max-w-5xl and centers,
and every block fills that column.

Superseded by the wave 10 delta below: the blocks become panels.

Delta 2026-12-09, wave 10: operator feedback round three reshaped the page
again, and this delta overrides the block layout and the diff above. The diff
feature is removed: the UI section, the `/diff` route, and its tests are gone.
The blocks become panels. Panels are not dropdowns. They share a two-column
grid on wide screens and each scrolls inside its own bounds, so no panel
forces a page scroll. Clicking a row previews the item inside the same panel.
The attempts panel carries the session title, the at-a-glance row for the
newest attempt, and the flat row list. The at-a-glance row needs no selection.
The live strip label prefers the session title over the raw id. A compactions
panel lists every committed compaction for the session: kind, reason, tokens
before and after, and messages removed. The source is the `post_compaction`
hook, registered as the eighth hook. The store gains a compactions table. It
is pruned by the age cap and wiped by clear. The route
`/sessions/{sid}/compactions` serves the panel.

Superseded by the wave 11 delta below: the at-a-glance row and the
session-titled panel header are gone. Panels tile a fixed grid, and rows
carry every fact inline.

Delta 2026-12-09, wave 11: operator feedback round four. The page fills the
viewport with a fixed grid. Panels tile the grid areas and scroll inside
their own bounds. The page itself never scrolls. Styling is self-contained.
The desktop build compiles Tailwind only from the app's own sources.
Plugin-only utility classes never compile. The session select stayed light
in dark mode. The page renders its own stylesheet scoped under `.ctxmon`.
The stylesheet reads the app's theme variables, which switch with dark mode.
The select mirrors the app theme via `color-scheme`. The attempts panel is
titled "Requests sent to the model". Each row carries the full answer
inline: call number, time, tools, messages, prompt size with token estimate,
host estimate, model, status, duration. No click is needed to read a row.
`list_turns` returns `request_char_count` and `approx_input_tokens` for
this. Clicking a row still selects it for the detail panels. The messages,
sections, and tools panels expand the clicked row's content in place. One
item is open at a time. The page remounts them per attempt.
`list_compactions` matches on either side of the session id pair, because a
rotated commit moves the transcript. The hook records compactions only while
the plugin is loaded. Earlier events are not recoverable.

Superseded by the wave 12 delta below: the live strip becomes a summary band,
and the search strip becomes an overlay.

Delta 2026-12-11, wave 12: the operator granted full redesign discretion. The
spec sheet lives in docs/UI_SPEC.md. It passed one adversarial review round
with 12 findings, all applied. The live strip becomes a summary band. KPI
groups name the session they track. A sparkline plots token growth across
attempts. The search strip becomes an overlay opened from a header toggle, so
the grid keeps the space. Attempt rows are two fixed lines with a status dot
and a signed token delta chip. Sections and tools rows carry share bars. Role
chips tint by role. Selection draws an accent border plus the hover fill.
Focus-visible outlines and tabular numerals join the stylesheet. The page
still never scrolls above 1100px. Below it the grid stacks and the page
scrolls. Panels cap at 320px.

Delta 2026-12-16, wave 13: operator feedback round six. Units U1 and U2 merged before this delta. U1 extended the store read model. U2 reshaped the desktop UI. This delta records what shipped. It overrides the attempt-row and compaction text above where they conflict.

The attempt row label #N is the 1-based position in the turns list the backend returns. That list is sorted by started_at ASC. The api_call_count field stops rendering. Compaction link labels use the index field of the link objects. Labels and links agree.

The attempt sub-line carries an aux chip naming aux_task. The compression chip has its own class, .ctxmon-aux-compression, tinted with the theme purple variable.

The sections bar carries the title "N% of system prompt chars" plus a visible percent. The tools bar carries the title "N% of the largest schema" plus a visible label. Bar geometry stays flex-none. Text and bar keep separate flex slots.

The raw capture head button copies the raw capture JSON. The Clipboard API is primary. A temporary textarea with execCommand is the fallback. The label swaps to "Copied" for 1.5 s, then back. A failure shows "Copy failed". This reverses the UI_SPEC copy-button non-goal. The operator request is the authorisation.

Each compaction row carries before, after, and compression link objects. A null after link draws as plain text. Clicking a link pins the linked session and selects the request. Expand shows the committed summary message text, the kept and discarded diff counts with expandable lists, and the compression link. One row opens at a time. The summary and restated-request messages match the bracketed heads `[CONTEXT COMPACTION` and `[STILL IN PROGRESS` with startsWith. A missing marker falls back to the kept and discarded diff.

Response text stays outside plugin storage. The committed summary message holds the full summary inline. The detail panel shows that text labeled as the committed record. Breakdown is derived at write time. A one-shot writer-gated backfill fills legacy rows. Legacy rows show totals only until the backfill lands. list_turns degrades breakdown to null on an unmigrated database. The backend reader stays read-only.

One stacked usage bar renders per attempt row. Segment order is prompt, tools, user, assistant, tool results, other. Widths are estTokens shares, chars over 4. The prompt segment renders the whole system prompt. Memory folds into it. The hover title lists the memory split and the provider-exact prompt_tokens. A null breakdown draws no bar. The row degrades to totals.

Wave 13 changed commit granularity. It landed as one commit per task instead of one commit per wave. Unit U1 shipped five commits and unit U2 shipped eight. Each commit names its wave part and pastes the gate output. History stayed linear with no merge commits.

Delta 2026-12-16, wave 14: operator feedback on hover tooltips and section bars. This delta records what shipped. It overrides the share bar and usage bar title text above where they conflict.

The 64px share bar and its visible percent leave the sections and tools rows. Every other row fact stays: label, chars, token estimate, description chars, parameter count, sort order, and click-to-expand.

A full-width stacked bar renders directly below both panel heads and spans the panel width. Sections size segments by share of prompt chars. Tools size segments by client-computed JSON byte size against the largest schema. One hue family per panel: cyan for sections, orange for tools. Each sub-item is a hue of the panel color, stepping lightness inside a window measured so every step holds 3:1 or better against both card backgrounds. Every step carries a hex fallback behind its token.

The usage bar loses its whole breakdown title. Hovering any bar segment outlines that segment only and shows a tooltip naming the segment type after a 1000 ms delay. Mouse leave clears the outline, the tooltip, and the pending timer. The hover interaction ships once in SegmentBar and serves all three bars.

Delta 2026-12-16, wave 15: operator feedback on the hue spread, row ribbons, and the request row tooltip. This delta records what shipped. It overrides the header bar hue text above where they conflict.

The sections and tools header bars step hue, saturation, and lightness together inside the measured window. The window spans counts 1 to 12 on the continuous step path, and every step holds 3:1 or better against both card backgrounds. The worst measured step keeps 3.06:1 on light and 3.10:1 on dark for the cyan family. The orange family keeps 4.20:1 and 3.11:1.

Each sections and tools row carries a 4px ribbon at its leading edge. The ribbon color is the header bar segment color at the same index. Both panels build the color array once and pass the same value to the segment and the ribbon, so the two can never diverge.

The request rows lose their native title tooltip. The long request name stays in the detail panels. The wave 14 segment hover stays exactly as shipped.

Delta 2026-12-16, wave 16: operator feedback on the compaction summary text, the tools palette, and the tools bar hover. This delta records what shipped. It overrides the startsWith summary extraction text above where they conflict.

Main-session compactions embed the committed summary block mid-message inside an assistant carrier message, so the startsWith rule alone found nothing there. The compaction detail now extracts in two stages. Stage one keeps the clean marker message. Stage two takes the first user, assistant, or system message whose content contains the marker. Role tool never matches, because tool results quote old compaction blocks.

The embedded block runs from the marker to the summary end line '--- END OF CONTEXT SUMMARY' when that line follows. Otherwise it runs to the first structural head at a line start. Otherwise it runs to the end of the content. The structural head set is [STILL IN PROGRESS, [ARCHIVE, [Context Recovery, [END OF. It was mapped from the live store read-only across compaction ids 6, 10, and 12.

The summary renders as the primary content in the scrollable summary block. The kept and discarded diff lists stay secondary. Both stages can come up empty. The detail then renders 'Summary not captured for this compaction.' instead of silence.

The tools header bar drops the orange hue family for a categorical wheel. Hues step evenly around the wheel from the 20 degree offset, so adjacent segments sit 360/count degrees apart. Saturation steps down the index. The lightness of each step is solved so the relative luminance lands on a target that steps up the index inside the contrast band.

Both palettes keep every step at 3:1 or better against both card backgrounds. The worst measured step keeps 3.17:1 on light and 3.29:1 on dark. Sections keep the cyan family unchanged. The token mechanism and the ribbon match from one shared color array stay intact.

The tools header bar hover verifies end to end against the shared SegmentBar interaction. Entering a segment starts the tooltip timer at exactly 1000 ms. The tooltip names the tool. The entered segment carries the outline class. Leave clears the outline, the tooltip, and the pending timer. The harness drives the tools chain with fake payloads. No hover timing or sections and requests behavior changed.

Delta 2026-12-16, wave 17: operator feedback on the bar gradients and the request bar aggregation. This delta records what shipped. It overrides the per-panel hue text and the frozen usage bar segment order above where they conflict.

The sections and tools header bars drop their index gradients for one shared qualitative palette. The palette holds 12 hues 30 degrees apart at a fixed saturation of 70. Each hue carries a luminance target cycled over five levels. A greedy farthest-first assignment picks each color as the unused candidate farthest from the previous pick in RGB distance. Counts past 12 double the pool with a luminance-shifted second variant per hue.

The operator dropped panel hue ownership, so the sections cyan family and the tools wheel are gone. The worst measured adjacent pair across counts 1 to 36 keeps RGB distance 161.1 and CIE dE76 78.3. The contrast floor keeps 3.33:1 on light and 3.35:1 on dark. The token mechanism and the ribbon match from one shared color array stay intact.

The request bar renders the ordered message breakdown. The backend derives breakdown.sequence at write time: one entry per message, role and content chars, in stored order. A system prompt stored apart from the messages prepends as the first entry. The bar draws one role-colored segment per message, sized by estTokens. Tool schemas get no segment, because the tools panel covers them. Rows stored before this wave carry no sequence and fall back to the aggregate bar.

The request bar scales against the context window when the displayed session is the focused session. context_max is not a captured field. It arrives from the session context_breakdown RPC for the focused session. Each segment takes its estTokens over context_max. The unfilled track shows the free context. When the messages overflow the window, every segment scales down proportionally so the fill clamps at 100 percent. A pinned session or a missing context_max keeps the bar self-relative.

Delta 2026-12-16, wave 18: operator feedback on the session dropdown clarity,
the dropped session titles, and the unclear child-parent links. This delta
records what shipped. It overrides the session selection text above where they
conflict.

The header session select becomes a grouped session picker. A trigger button
shows the current session label and request count and opens a panel below it.
The panel lists root sessions by last activity and nests each subagent child
under its parent. Each row shows the resolved label, the request count, and a
relative last-activity time. A child row carries a child marker, the subagent
id, the role, and the parent label, so the parent is never ambiguous. A
rotated session names the session it continued from. The focused row and the
selected row carry distinct markers. Escape or an outside click closes the
panel.

Session titles carry across the compaction lineage. The backend derives a
lineage per session: the compaction conversation group, ordered oldest first,
including the session itself. Two sessions share a group when a compactions
row links them in either direction. The picker resolves a row title from the
host title of the session or, when absent, the first titled member of its
lineage. Every rotation of a conversation therefore shows the conversation
title instead of a bare id.

The backend enriches GET /sessions. Each session row gains parent_session_id,
child_subagent_id, child_role, a children array, and a lineage array. The
child fields and the children list derive from the subagent links. The lineage
derives from the compactions table. list_sessions stays available. The route
stays backward compatible. The dashboard reader stays read-only.

Delta 2026-12-16, wave 19: operator review called the wave 18 picker a flat
list. Nothing showed what belongs to what, or whether a session is a branch
or a sub-agent. This delta records the hierarchy fix. It changes presentation
only. The wave 18 row fields stay the source.

A compaction lineage now renders as one group. An uppercase header states the
conversation title and the member count. The members chain oldest first on a
purple tint, each continuation marked with an arrow. A lineage naming an
absent member degrades to a standalone row with a branch pill. Subagent
children nest beneath the row they belong to on a blue tint. Groups rank by
their newest member's activity, so a chain stays near its most recent
session. The trigger prefers the resolved conversation title.

Delta 2026-12-16, wave 20: operator nit on the picker panel. Grouped rows
truncated their text at the old panel width. The panel now spans 340px to
520px wide and scrolls past 440px tall. Presentation only. The wave 18 row
fields and the wave 19 hierarchy stay the source.

Delta 2026-12-16, wave 21: picker rows overran the panel. Each row carried
an explicit full width plus its indent margin, so every indented row
overshot the panel by its margin. A faint horizontal scrollbar appeared at
the bottom of the panel. Rows now stretch to the panel width minus their
indent. Presentation only. The wave 20 sizing and the wave 19 hierarchy
stay the source.

Delta 2026-12-16, wave 22: the operator flagged the child row role pill and
the restated parent name as redundant. The row drops the role pill and the
restated parent name. The nesting and the group header carry the parent
identity. The marker pill now reads sub-agent. Presentation only. The wave
21 row sizing and the wave 19 hierarchy stay the source.

Delta 2026-12-17, wave 23: final review hardening pass. The host reports
api_duration in seconds. The duration_ms column stores milliseconds, so the
capture boundary converts once. A failed auxiliary call marks the record
status error with the error type and message. The success path marks status
ok. Provider error text runs the pattern pass before an update write. The
base_url column drops userinfo credentials at insert, and a key-shaped query
value is pattern-redacted. A credential-shaped dict key is redacted even
when the value matches no pattern. The pattern table adds gitlab, npm, pypi,
and stripe live keys, and the Google API key pattern widens past 35
characters. The db file chmods to 0600 at init. Clear runs VACUUM after the
wipe. The config parse caches on the file mtime and size pair. The catalog
name matches plugin.yaml. The disclosure line gains provider error text in
the README and the catalog entry.

## Implementation waves

| Wave | Content | Gate |
|---|---|---|
| 0 | Repo, docslop config, this design doc | docslop checks green |
| 1 | Python core: plugin.yaml, capture, store, sections, redact | pytest green, callback microbenchmark under 5 ms |
| 2 | Backend API: routes, socket, profile scope | pytest green, doctor ok |
| 3 | Desktop UI: page, chip, palette, views | harness green, validate desktop surface check ok |
| 4 | Packaging: dashboard manifest, catalog entry, README | validate green |
| 5 | Live verification on this machine | DB shows live captures, mapping measurements (a)-(c) recorded, live latency measured, logs clean |
| 6 | Final review fixes: storage caps, redaction scope, FTS dedupe, docs | pytest green, validate green, docslop green |
| 7 | Round 4 fixes: sections cap reservation, search dedupe, tuple redaction | pytest green, validate green, docslop green |
| 8 | UI redesign: single page, session titles, at-a-glance summary | harness green, validate green, docslop green |
| 9 | UI round two: flat attempt rows, theme-safe selects, capped column | harness green, validate green, docslop green |
| 10 | UI round three: panels, compactions panel, diff removed | pytest green, harness green, validate green, docslop green |
| 11 | UI round four: fixed grid, inline row facts, self-contained styling | pytest green, harness green, validate green, docslop green |
| 12 | UI round five: summary band, sparkline, status dots, bars, search overlay | pytest green, harness green, validate green, docslop green |

The desktop surface lint runs inside `hermes plugins validate`
(`hermes_cli/plugin_validate_desktop.py`), so wave 3 runs the same command as
wave 4's gate. Each wave lands as one commit. The commit message names the
wave and pastes the gate command output for that wave. Gate commands live in
`AGENTS.md`.

## Risks and open questions

| Item | Status |
|---|---|
| Prompt marker drift across Hermes versions | Mitigated: marker table in code, raw fallback |
| Session id mapping across desktop and agent | Wave 5 names the measurements (a)-(c) |
| Tool schemas beyond the sanitized body cap | Documented, env knob, tools view flags truncation |
| Storage growth on busy sessions | Count, age, and total-bytes caps, prune on write |
| Socket support on all hosts | Polling floor plus the 501 ladder row |
| FTS5 availability in `plugin_db()` | Measured available (sqlite 3.53.1), LIKE fallback guards other builds |
| `requires_hermes` floor honesty | Pinned `>=1.0.0`, the tested release |
| Import mechanism for the subpackage | Resolved: relative imports plus `_load_sibling` |
| Callback and manifest contracts | Verified in round 2, cited in Ground truth |
