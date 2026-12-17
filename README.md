# Hermes Context Monitor

A Hermes Desktop plugin that shows exactly what is sent to the model on every
turn: the full system prompt, every tool schema, every message, with per-section
token accounting. Capture runs through the public observer hooks, storage stays
on the local machine, and the UI is native to the desktop app.

Status: implemented. Capture backend, dashboard API, and desktop UI are built
and gated. See `docs/DESIGN.md` for the design and `docs/SUBMISSION.md` for
the marketplace submission steps. The catalog entry lives at
`catalog/context-monitor.yaml`.

## Features

- Exact request capture on every provider attempt, including retries,
  auxiliary calls, and subagent sessions.
- Section-level breakdown of the system prompt with token estimates.
- Tool and message views with sizes and expandable raw content.
- A single page that fills the viewport on a fixed panel grid. It opens on
  the last active session, and the page itself never scrolls above 1100px.
  Conversation titles label sessions when the host exposes them. A summary
  band carries the live context KPIs and a token growth sparkline. Every
  attempt row carries its facts inline with a status dot and a token delta.
  Sections and tools panels carry a header share bar, each row a thin ribbon,
  and search opens as an overlay.
- Each attempt row carries a color-coded token usage bar that renders the
  ordered message breakdown by role.
- A compactions panel: what was compacted, tokens before and after, and
  messages removed.
- The raw capture panel carries a copy button that puts the record JSON on
  the clipboard.
- Live category numbers from the core breakdown RPC, even before the first
  capture lands.

## Privacy

Local storage only. This plugin makes no network calls. Telemetry stays off.
Credential access stays out. Stored content passes a pattern redaction pass
by default. Retention caps bound disk growth, and a clear action is one user
gesture. See docs/DESIGN.md.

Disclosure: reads and stores conversation content, system prompts, tool
schemas, model and provider metadata, provider error text, and session ids
locally. No external services, no credentials, no shell, no self-updater.

## Install

Not published yet. Development install:

```bash
cp -r . ~/.hermes/plugins/hermes-context-monitor
hermes plugins enable hermes-context-monitor
```

Then enable the Desktop half in Settings, then Plugins, and open the
Context Monitor page.

## License

MIT. See LICENSE.
