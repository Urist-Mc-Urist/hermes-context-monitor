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
`subagent_definitions`, `memory`, `conversation`. A user who asks what exactly
sits in the system prompt, or which tools carry which schemas, gets no answer
inside the app. The transcript store holds conversation messages but no
per-attempt system prompt and no tool schemas. The request dump files hold
full bodies but only on retry exhaustion or a debug flag, and offer no query
surface.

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

### Import mechanism

The loader builds the plugin module with `spec_from_file_location` and
`submodule_search_locations` pointing at the plugin dir. So `__init__.py`
uses relative imports: `from .context_monitor import capture`.

The dashboard backend imports standalone, outside the package. Absolute
imports of the subpackage therefore fail inside `plugin_api.py`. It loads
sibling modules by path with a `_load_sibling` helper, the pattern
hermes-mobile-app-connector uses.

### Capture pipeline

```text
agent thread:  pre_api_request -> record dict -> bounded queue put
worker thread: queue -> store write (SQLite) -> socket broadcast
```

- `register(ctx)` calls `ctx.register_hook(hook_name, callback)` for each
  hook. Every callback is `def cb(**kwargs)`.
- `provides_hooks` in plugin.yaml lists the eight registered hooks:
  `pre_api_request`, `post_api_request`, `api_request_error`,
  `pre_auxiliary_call`, `post_auxiliary_call`, `subagent_start`,
  `subagent_stop`, `post_compaction`. Validate fails on a hook registered but
  undeclared.
- A record carries every hook field plus derived section classification,
  computed once at write time.
- The queue is bounded. Overflow drops the oldest pending record and logs
  once. SQLite stays the durable path.
- Every callback is wrapped in try/except, per the fail-open hook contract.
- `post_api_request` merges usage into the open record keyed by
  `api_request_id`, and converts the host `api_duration` seconds to the
  stored `duration_ms` milliseconds.
- `api_request_error` marks the record failed with status and reason.
- `post_auxiliary_call` marks the record status error with the error type and
  message on failure, or status ok on success.
- Auxiliary attempts carry `aux_task` and stay out of the main timeline by
  default. A filter shows them on demand.
- Subagent hooks link child records to the parent turn through
  `parent_session_id` and `child_session_id`.

### Capture coverage

What arrives whole and what can drop, per channel.

| Channel | Hook field | Cap |
|---|---|---|
| Identity, counts, timing, outcome, usage | own kwargs | none |
| System prompt | `system_prompt` | none |
| Messages | `request_messages` | none |
| Tool schemas and kwargs copy | `request.body` | host char cap, 50,000 by default |
| Compaction events | `post_compaction` | none |

The char cap lives in the host sanitizer, not in this plugin. Past it the
whole `request` payload becomes a `_truncated` marker, so `tools` and `body`
arrive empty while `tool_count` and `message_count` survive from agent state.
The record flags that in the `truncated` column and the Tools panel names it.
Raise `HERMES_PLUGIN_PAYLOAD_MAX_CHARS` in the gateway environment to lift the
cap; the cost is a larger hook payload on every call. Measured on 2026-12-17:
the default fired at 133,118 encoded chars and the largest stored payload was
479,626, so a 5,000,000 cap covers ten times the observed maximum.

### Storage

- SQLite in the plugin data dir via `plugin_db()`. The dir survives
  `hermes plugins update` and follows the active profile. Re-resolve the
  connection after a profile switch.
- Tables: `requests` for identity, counts, timing, outcome, and the payload
  blob; `sessions` as a derived index; `compactions` for committed compaction
  events; an FTS5 index on message content.
- Indexes: `api_request_id` unique for record reads, `(session_id, turn_id)`
  for the turn list. The sessions index and FTS5 index serve the session list
  and search.
- The bundled build measured FTS5 available. A LIKE fallback guards
  non-bundled builds.
- Retention prunes on write. Defaults keep 500 requests or 7 days, whichever
  binds first. `max_total_bytes` caps stored payload bytes at 500 MiB, pruned
  oldest-first. Payloads store whole. No per-request cap prunes a record.
- The `truncated` column marks a capture that did not arrive whole: rows the
  old per-request cap trimmed, or rows where the host swapped the hook request
  payload for a `_truncated` marker once it passed
  HERMES_PLUGIN_PAYLOAD_MAX_CHARS, 50,000 chars by default. New captures set
  it from the marker.
- The db file is chmod 0600 at init, best-effort.
- Clear wipes the tables and runs VACUUM after the transaction so freed pages
  leave the file.
- WAL mode, `busy_timeout` 5000 ms. One writer thread in the agent process.
  Readers use short-lived connections in the web server process.

### Backend API

`dashboard/plugin_api.py` exposes an APIRouter mounted at
`/api/plugins/hermes-context-monitor`. The dashboard scanner mounts a backend
only when `dashboard/manifest.json` declares an `api` field. The mount also
requires the plugin on the `plugins.enabled` allow-list. This plugin is
api-only: the dashboard web UI stays unbuilt, and the desktop UI half carries
the interface.

| Route | Method | Purpose |
|---|---|---|
| `/health` | GET | Capture status, counts, retention, schema version |
| `/sessions` | GET | Session list with counts, lineage, and last activity |
| `/sessions/{sid}/turns` | GET | Turn list for one session |
| `/sessions/{sid}/compactions` | GET | Compaction events for one session |
| `/requests/{rid}` | GET | Full record: sections, tools, messages, usage |
| `/search` | GET | Query across stored content within retention |
| `/events` | websocket | Pushes on new capture, polling as fallback |
| `/clear` | POST | Wipe stored data behind a confirmation header or body |

Reads are read-only. The only write paths are capture itself and explicit
clear. The `/clear` route requires a confirmation: a custom header, or a JSON
body field `{"confirm": "wipe"}`. The desktop bridge carries no header field,
so the body form is what the UI sends.

Profile scoping follows the hermes-memory-ui pattern: a try/except import of
`_config_profile_scope` that fails closed with HTTP 501 on an explicit profile
request when the helper is absent.

The settings parse is cached on the config file's mtime and size pair, so
each dashboard request and `/events` poll re-reads without re-parsing.

### Desktop UI

Contributions:

- A `ROUTES_AREA` page at `/context-monitor`, with a sidebar nav row and a
  palette command.
- A `STATUSBAR_AREAS.right` chip showing the context percent from
  `host.state.focusedUsage`. Clicking it navigates to the page.
- The page follows `host.state.focusedSessionId` and
  `focusedStoredSessionId`.

The page is a single scroll on a fixed panel grid. Panels tile the grid areas
and scroll inside their own bounds, so no panel forces a page scroll. Styling
is self-contained under `.ctxmon` and reads the app's theme variables, which
switch with dark mode. Panels:

1. Summary band: live context KPIs and a token growth sparkline.
2. Attempts: "Requests sent to the model". Numbered rows with timestamp,
   status dot, token delta, and a color-coded usage bar that renders the
   ordered message breakdown by role.
3. System prompt sections: classified sections with char counts and estimated
   tokens, a header share bar, and a ribbon per row.
4. Tools: every schema sent, sized and colored, expandable to raw JSON.
5. Messages: role, size, and expandable raw content.
6. Compactions: what was compacted, tokens before and after, and messages
   removed.
7. Raw capture: the full stored payload as formatted JSON, with a copy button.
8. Search: an overlay opened from a header toggle, querying retained content.

A grouped session picker in the header lists root sessions by last activity
and nests each subagent child under its parent. Session titles carry across
the compaction lineage.

Data access uses `ctx.rest` with the app's React Query client. A
`refetchInterval` of 5s applies while the focused session is busy, 30s
otherwise. `ctx.socket` push invalidates the focused view on capture. Polling
remains the floor. The page also calls
`host.request('session.context_breakdown')` for live category numbers.

## Data model

One request record holds these field groups.

| Group | Fields |
|---|---|
| Identity | session_id, task_id, turn_id, api_request_id, api_call_count, retry_count, platform, model, provider, base_url, api_mode |
| Counts | message_count, tool_count, approx_input_tokens, request_char_count, max_tokens |
| Timing | started_at, ended_at, duration_ms |
| Outcome | status, finish_reason, usage, error |
| Payload | system_prompt, messages, tools, body |
| Derived | sections, per-item sizes, breakdown, truncated flag |
| Links | parent and child session, turn, and subagent ids from subagent hooks, aux_task |

`turn_id` groups the attempts of one user turn. `api_call_count` orders them.
Retries share a turn.

## Section classification

The system prompt assembles in known tiers with known markers. The classifier
scans the marker table in order and assigns spans to labeled sections.
Anything unmatched lands in `unclassified`. The raw view is always available
as the source of truth.

| Section | Marker |
|---|---|
| identity | Leading block before the first known marker |
| project context | `# Project Context` |
| skills index | `<available_skills>` block |
| memory | `MEMORY (your personal notes)` |
| user profile | `USER PROFILE (who the user is)` |
| runtime environment | `# Hermes runtime environment` |

Classification is best-effort and version-tolerant. Markers live in a table.
An unknown prompt degrades to one `unclassified` block plus the raw view.

## Token accounting

Three tiers, each labeled.

| Tier | Source | Display |
|---|---|---|
| Provider-exact | `usage.prompt_tokens` from `post_api_request` | Plain number |
| Host estimate | `approx_input_tokens` from the pre hook | `~` prefix |
| Local estimate | chars/4 heuristic per section, tool, message | `~` prefix, labeled estimated |

A number never displays as exact unless it comes from the provider usage.

## Live updates

The backend declares `/events` with `@router.websocket` on the plugin
APIRouter. The handler tails the store and broadcasts to each socket when a
capture lands. The desktop invalidates the focused session queries on the
event. Polling stays the floor. `ctx.socket` goes silent on OAuth remotes, and
hosts without websockets return HTTP 501.

## Session mapping

The hook `session_id` is the agent session identity. Derived shapes exist:
`cron_`, `bg_`, `room_`, `api_`, `run_`, plain uuid4. The desktop tracks a
runtime id and a stored id. The backend matches in this order:

1. Exact match on `session_id`.
2. Exact match on `focusedStoredSessionId`.
3. Suffix match on the last id segment.
4. Fallback: the session browser lists captured sessions.

The backend enriches GET /sessions with parent and child ids, a children
array, and a lineage array derived from the compactions table, so the picker
can nest subagent children and chain compaction lineages.

## Privacy and security

- Local only. No network calls, no telemetry, no third-party services.
- The plugin pattern pass covers stored message, system prompt, tool, body,
  and provider error text, and runs before the write. The base_url column
  drops userinfo credentials at insert. Message content arrives as a string
  or as a list of parts. The pass reaches both shapes. A value under a
  credential-shaped key is redacted even when it matches no pattern.
- Header material, including `extra_headers`, is stripped before storage.
- Retention caps bound stored payload bytes. The FTS index and WAL can add an
  uncounted share.
- Clear is a user gesture in the UI, behind a confirmation dialog.
- Enabling the plugin is the consent step. The first page open with capture
  enabled shows a first-run notice naming what is stored, with the clear
  gesture.
- The catalog disclosure states: reads and stores conversation content,
  system prompts, tool schemas, model and provider metadata, provider error
  text, and session ids locally, no external services, no credentials, no
  shell, no self-updater.

## Performance

- Payload construction runs only while a plugin or a first-party observer
  registers the hooks.
- Capture cost per attempt: one record dict, one queue put, one SQLite write
  off the agent thread.
- Section classification runs once per record at write time. The UI reads
  precomputed spans.
- The capture callback's agent-thread cost is a pytest microbenchmark of the
  record dict plus queue put. Target: under 5 ms.

## Failure modes

| Failure | Behavior |
|---|---|
| Hook callback raises | Caught, logged once, agent loop unaffected |
| Host hook payload over its char cap | Request body and tools arrive as a marker; the record flags truncated and the Tools panel names the gap |
| Gateway restart | In-memory ring lost, SQLite history intact |
| Plugin disabled | No capture, desktop half shows breakdown numbers plus a notice |
| Backend unreachable | Page shows breakdown numbers plus a notice, no crash |
| Profile helper absent | HTTP 501 on explicit profile requests, current profile works |
| Store lock contention | Bounded retry within `busy_timeout`, then drop with a log |
| Disk full | Write failure logged, record dropped, loop unaffected |

## Configuration

`config_schema` keys, all non-secret. Flat leaf names under
`plugins.entries.<id>.settings`:

| Key | Default | Meaning |
|---|---|---|
| `capture_enabled` | true | Register hooks and store records |
| `retention_requests` | 500 | Max stored requests |
| `retention_days` | 7 | Max record age in days |
| `max_total_bytes` | 524288000 | Total stored payload bytes cap, 500 MiB |
| `redact_enabled` | true | Pattern redaction pass |
| `refetch_busy_ms` | 5000 | Busy poll floor |

`requires_env`: none. No credentials of any kind.

## Testing

| Layer | Method |
|---|---|
| Classifier | pytest: marker table, unknown prompts, empty prompt |
| Store | pytest: write, read, prune, FTS fallback, whole-payload storage, total cap |
| Capture | pytest: fake hook payloads, fail-open on raise, queue overflow, usage merge |
| Capture latency | pytest microbenchmark, 5 ms threshold |
| API | pytest: router handlers with the FastAPI stub pattern, profile scope, websocket route |
| Entry | pytest: register() hook wiring, disable switch, manifest hook match |
| Desktop JS | Node harness: stub tree, import plugin.js as `.mjs`, assert contributions and shallow render |
| Admission | `hermes plugins validate <path> --install-deps` |

The stubs are real files so the harness does not rely on package.json
`exports`. plugin.js stays on the ES2019 syntax floor. Tests use temp
directories and fake payloads. A test never reads a live session database.

## Marketplace packaging

- Catalog entry `catalog/context-monitor.yaml`: name, description carrying
  the disclosure line, repo URL, pinned 40-hex sha, category `desktop`, tier
  community, capabilities block, `requires_hermes: ">=1.0.0"`, version label.
- Submission is a PR adding the entry file to `plugin-catalog/` in
  NousResearch/hermes-agent. A maintainer merges after CI runs
  `hermes plugins validate` at the pin.
- The README carries the disclosure lines and a screenshot.
- No self-updater. Updates reach users only through SHA-bump PRs.

The capabilities block declares the registered hooks and nothing else: no
tools, no middleware, no env vars.

## Delta

2026-12-17: the summary band keeps the context percent and window KPIs. They
read live once a turn has run, so they stay. The tools and sections
header bars already render null when the capture carries no rows; a harness check now locks that in so a stale bar can never survive a switch to
a request without tools. The per-request payload cap is removed. A live
session stored 865,430 chars of messages, which left no room for the 30 tool
schemas, so the cap dropped them and the Tools panel stayed empty while the
rows still read 30 tools. Nothing is pruned to fit a per-request cap
anymore: payloads store whole. Retention and the total-bytes cap still prune
whole records, and the footer shows stored size with a clear control. A legacy
record the old cap trimmed keeps its flag, and the messages panel names the
gap between the stored rows and the hook count. The host's own hook payload
cap, 50,000 chars by default, can still drop the body and tools on long
histories; the record flags that and the Tools panel names it.