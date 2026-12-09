# Context Monitor Design

Context Monitor shows exactly what Hermes sends to the model on every turn.
The desktop app reports token estimates per category today. It does not show
the content behind those numbers. This plugin captures every provider request,
stores it on the local machine, and renders the full payload in a native
desktop view.

The deliverable is one plugin package with two halves: a Python capture
backend and a Desktop UI half. It changes no core code and makes no network
calls.

## Problem

The built-in context gauge reports category token counts: system prompt,
skills, tools, messages, memory. The numbers come from
`agent/context_breakdown.py` and the `session.context_breakdown` RPC. A user
who asks what exactly sits in the system prompt, or which tools carry which
schemas, gets no answer inside the app.

Sources that already exist and why each one fails to answer the question:

| Source | Holds | Why it does not answer |
|---|---|---|
| `session.context_breakdown` RPC | Category token estimates, context-file manifest, cache window | Numbers only, no content |
| `~/.hermes/sessions/*.jsonl` transcripts | Persisted conversation messages | No per-attempt system prompt, no tool schemas |
| `~/.hermes/sessions/request_dump_*.json` | Full request bodies | Written only on retry exhaustion or with `HERMES_DUMP_REQUESTS` set. Carries auth headers. Offers no query surface |

## Ground truth

Facts measured against the local hermes-agent checkout, v1.0.0, commit
2e0157dd9307. Paths are repo-relative. A future Hermes release can move any
line below. The design re-verifies each citation before the pin.

| Fact | Evidence |
|---|---|
| `pre_api_request` fires before every provider attempt, carrying raw `request_messages`, `system_prompt`, `conversation_history`, counts, and correlation ids | `agent/turn_api_request.py:85-110` |
| The sanitized `request` body covers the full provider payload minus `timeout` and `http_client` | `agent/api_request_hooks.py:134-140` |
| Sanitizer caps: 50,000 chars default via `HERMES_PLUGIN_PAYLOAD_MAX_CHARS`, strings 8,000 then 1,000, sequences 200 then 50, sensitive keys redacted | `agent/api_request_hooks.py:52-57,117-132` |
| Raw `request_messages` and `system_prompt` hook fields are uncapped passthroughs | `agent/turn_api_request.py:81-82,100-101` |
| `post_api_request` carries provider-exact `usage`, `finish_reason`, `api_duration` | `website/docs/developer-guide/observer-hooks.md:152-159` |
| `api_request_error` carries status, retry fields, an error dict, and the failed request | `observer-hooks.md:161-169` |
| Auxiliary calls report through `pre_auxiliary_call` and `post_auxiliary_call` with `aux_task` | `observer-hooks.md:140-141` |
| `subagent_start` and `subagent_stop` carry parent and child session and task ids | `observer-hooks.md:277-293` |
| Hook callbacks are fail-open, and payload construction is gated on `has_hook` | `observer-hooks.md:54-56,316-319` |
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
3. Coverage. Every attempt fires the hooks: main loop, retries, fallbacks,
   auxiliary calls, and child agents.
4. Cost control. Payload construction happens only when a plugin registers
   the hooks. A disabled plugin costs nothing.

The breakdown RPC stays as a complement. It gives live category numbers for
the focused session without capture, so the page is useful before the first
record lands.

## Architecture

### Package layout

```text
hermes-context-monitor/
├── plugin.yaml              # manifest: name, version, requires_hermes, config_schema
├── __init__.py              # register(ctx): hooks, storage wiring, shutdown
├── context_monitor/
│   ├── capture.py           # hook callbacks: build records, enqueue
│   ├── store.py             # SQLite ring, pruning, queries
│   ├── sections.py          # system prompt section classification
│   ├── redact.py            # pattern redaction over stored content
│   └── config.py            # defaults, config_schema binding
├── dashboard/
│   └── plugin_api.py        # FastAPI router: REST reads, socket push
├── desktop/
│   └── plugin.js            # Desktop UI half, plain ESM
├── tests/
├── docs/
└── catalog/
    └── context-monitor.yaml # prepared catalog entry, submission artifact
```

The plugin directory is not guaranteed on `sys.path` when Hermes loads
`__init__.py` by file path. Wave 1 verifies the import mechanism with
`hermes plugins doctor` and adds an explicit path insert in `__init__.py` if
needed.

### Capture pipeline

```text
agent thread:  pre_api_request -> record dict -> bounded queue put
worker thread: queue -> store write (SQLite) -> socket broadcast
```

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

- SQLite in the plugin data dir via `plugin_db()`. The dir survives
  `hermes plugins update` and follows the active agent.
- Tables: `requests` for identity, counts, timing, outcome, and the payload
  blob; `sessions` as a derived index; an FTS5 index on message content when
  the build supports it, a LIKE fallback otherwise.
- Retention prunes on write. Defaults keep 500 requests or 7 days, whichever
  binds first. One request stores at most 1 MiB. Larger payloads store
  truncated with a `truncated` flag.
- WAL mode. One writer thread. Readers use short-lived connections.

### Backend API

`dashboard/plugin_api.py` exposes an APIRouter mounted at
`/api/plugins/hermes-context-monitor`.

| Route | Method | Purpose |
|---|---|---|
| `/health` | GET | Capture status, counts, retention, schema version |
| `/sessions` | GET | Session list with counts and last activity |
| `/sessions/{sid}/turns` | GET | Turn list for one session |
| `/requests/{rid}` | GET | Full record: sections, tools, messages, usage |
| `/diff` | GET | Two request ids: message and prompt changes |
| `/search` | GET | Query across stored content within retention |
| `/events` | socket | Push on new capture, polling as fallback |
| `/clear` | POST | Wipe stored data, user gesture only |

Reads are read-only. The only write paths are capture itself and explicit
clear. Profile scoping follows the hermes-memory-ui convention, a
`_config_profile_scope` dependency, so the desktop profile query works on
both hosts.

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
3. Tools. A table of name, toolset, description size, parameter count, with
   expandable schema JSON.
4. Messages. A role-ordered list with sizes and tool-call counts, expandable
   content.
5. Raw. The full stored payload as formatted JSON.
6. Diff. Compare two attempts: added, removed, changed messages, and a system
   prompt change note with cache impact.
7. Search. Query across retained content.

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
| Backend enabled, no captures yet | Breakdown numbers plus an empty state |
| Backend disabled | Breakdown numbers plus a notice naming the disabled half |
| Remote gateway without the backend route | Breakdown numbers plus a notice |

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
| Links | parent and child ids from subagent hooks, aux_task |

`turn_id` groups the attempts of one user turn. `api_call_count` orders them.
Retries share a turn.

## Section classification

The system prompt assembles in known tiers with known markers. The classifier
scans the marker table in order and assigns spans to labeled sections.
Anything unmatched lands in `unclassified`. The raw view is always available
as the source of truth.

Initial marker table, config-overridable:

| Section | Marker |
|---|---|
| identity | Leading block before the first known marker, SOUL.md or the default identity |
| project context | `# Project Context` |
| skills index | `<available_skills>` block |
| memory | `## Persistent Memory`, plus memory-provider context markers |
| user profile | `## User Profile` |
| runtime environment | `# Hermes runtime environment` |
| platform hints | Platform guidance block |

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

The backend pushes a socket event when a capture completes. The desktop
invalidates the focused session queries on the event. Polling stays as the
floor because `ctx.socket` is a no-op on OAuth remotes. No polling runs while
the page is hidden; the page suspends queries on unmount.

## Session mapping

The hook `session_id` is the agent session identity. The desktop tracks a
runtime id and a stored id. The backend matches in this order:

1. Exact match on `session_id`.
2. Exact match on `focusedStoredSessionId`.
3. Suffix match on the last id segment.
4. Fallback: the session browser lists captured sessions by id.

Wave 5 verifies the mapping against a live session. The UI always keeps the
session browser reachable as the fallback.

## Privacy and security

- Local only. No network calls, no telemetry, no third-party services.
- Storage holds conversation content. The hook payload already redacts
  sensitive keys. The plugin adds a pattern pass for API key shapes and
  bearer tokens over stored message and tool content, on by default.
- Header material, including `extra_headers`, is stripped before storage.
- Retention caps bound disk growth. Clear is a user gesture in the UI and on
  the settings page.
- The catalog disclosure states: reads and stores conversation context
  locally, no external services, no credentials, no shell, no self-updater.

## Performance

- Hook registration gates payload construction. A disabled plugin costs
  nothing.
- Capture cost per attempt: one record dict, one queue put, one SQLite write
  off the agent thread.
- Section classification runs once per record at write time. The UI reads
  precomputed spans.
- Wave 1 measures the added agent-thread latency per attempt. Target: under
  5 ms. The measurement gates the wave.
- Storage overhead stays under 1 MiB per request by default.

## Failure modes

| Failure | Behavior |
|---|---|
| Hook callback raises | Caught, logged once, agent loop unaffected |
| Payload over the size cap | Stored truncated with a flag, env var raises the cap |
| Gateway restart | In-memory ring lost, SQLite history intact |
| Plugin disabled | No capture, desktop half shows breakdown numbers plus a notice |
| Backend unreachable | Page shows breakdown numbers plus a notice, no crash |
| Concurrent sessions | Records keyed by session_id, one writer thread serializes |
| Disk full | Write failure logged, record dropped, loop unaffected |

## Configuration

`config_schema` keys, all non-secret:

| Key | Default | Meaning |
|---|---|---|
| `capture.enabled` | true | Register hooks and store records |
| `retention.requests` | 500 | Max stored requests |
| `retention.days` | 7 | Max record age in days |
| `store.max_request_bytes` | 1048576 | Per-request payload cap |
| `redact.enabled` | true | Pattern redaction pass |
| `ui.refetch_busy_ms` | 5000 | Busy poll floor |

`requires_env`: none. No credentials of any kind.

## Testing

| Layer | Method |
|---|---|
| Classifier | pytest: marker table, unknown prompts, empty prompt, reordered sections |
| Store | pytest: write, read, prune, FTS fallback, size cap, concurrency |
| Capture | pytest: fake hook payloads, fail-open on raise, queue overflow, usage merge |
| API | pytest: router handlers with the FastAPI stub pattern, profile scope |
| Plugin load | `hermes plugins doctor <path>` with a temp HERMES_HOME |
| Desktop JS | Node harness: stub the three specifiers, import plugin.js, assert contributions and render |
| Admission | `hermes plugins validate <path> --install-deps` |
| Live | Enable on this machine, trigger turns, read the plugin DB, check gateway logs |

Tests use temp directories and fake payloads. A test never reads a live
session database.

## Marketplace packaging

- Catalog entry `catalog/context-monitor.yaml`: name, description with the
  disclosure line, repo URL, pinned 40-hex sha, category `desktop`, tier
  community, capabilities block, `requires_hermes` floor at the tested
  release, version label.
- Submission is a PR adding the entry file to `plugin-catalog/` in
  NousResearch/hermes-agent. A maintainer merges after CI runs
  `hermes plugins validate` at the pin.
- The README carries the disclosure lines and screenshots.
- No self-updater. Updates reach users only through SHA-bump PRs.

The capabilities block declares the registered hooks and nothing else: no
tools, no middleware, no env vars. Rule 6 fails the entry when declarations
drift from reality, so the block is generated from the same source that
registers the hooks.

## Implementation waves

| Wave | Content | Gate |
|---|---|---|
| 0 | Repo, docslop config, this design doc | docslop checks green |
| 1 | Python core: capture, store, sections, redact | pytest green, latency measured |
| 2 | Backend API: routes, socket, profile scope | pytest green, doctor ok |
| 3 | Desktop UI: page, chip, palette, views | harness green, surface lint ok |
| 4 | Packaging: manifest, catalog entry, README | validate green |
| 5 | Live verification on this machine | DB shows live captures, logs clean |

Each wave lands as one commit. The commit message names the wave and pastes
the gate command output for that wave. Gate commands live in `AGENTS.md`.

## Risks and open questions

| Item | Status |
|---|---|
| Prompt marker drift across Hermes versions | Mitigated: configurable table, raw fallback |
| Session id mapping across desktop and agent | Verified live in wave 5 |
| Tool schemas beyond the sanitized body cap | Documented, env knob, tools view flags truncation |
| Storage growth on busy sessions | Retention caps, prune on write |
| Socket support on all hosts | Polling fallback designed in |
| FTS5 availability in `plugin_db()` | Feature-detect, LIKE fallback |
| `requires_hermes` floor honesty | Pinned to the tested release |
| Import mechanism for the subpackage | Verified in wave 1 with doctor |
