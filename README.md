# Hermes Context Monitor

A Hermes Desktop plugin that shows exactly what each turn sent to the model:
the full system prompt, every tool schema, every message, and the provider's
outcome, with per-section token accounting. Capture runs through the public
observer hooks, storage stays on the local machine, and the interface is
native to the desktop app.

![Context Monitor desktop page](docs/ui.png)

## Capture

Every provider attempt, including retries, auxiliary calls, and subagent
sessions. Each record stores the identity fields, the system prompt, the tool
schemas, the ordered messages, the usage and finish reason, the provider error
text on failure, and a per-role token breakdown. Response text is never
captured.

The system prompt and the messages ride as their own hook fields and never
cap. One channel can: the host caps the hook's request payload at 50,000
chars by default (`HERMES_PLUGIN_PAYLOAD_MAX_CHARS`), and past that the tool
schemas and the kwargs copy drop while messages and the prompt survive. The
record flags it and the Tools panel names the gap. Raise the env var in the
gateway to lift the cap.

## Notice: the hook payload cap

The host sanitizer caps the hook's request payload at 50,000 encoded chars by
default. Past that cap the whole payload becomes a `_truncated` marker, so a
capture loses its tool schemas and its kwargs copy. Messages, the system
prompt, counts, usage, and errors ride as their own fields and never drop.
An affected record sets the `truncated` flag and the Tools panel names the
gap, so a missing schema is never silent.

Measured on 2026-12-17: the default fired at 133,118 encoded chars and the
largest stored payload was 479,626. Lift the cap with the command below. It
writes a systemd drop-in for the gateway unit, reloads, and restarts it. The
restart interrupts live agent sessions, so run it when nothing is mid-turn.

```bash
mkdir -p ~/.config/systemd/user/hermes-gateway.service.d \
  && printf '[Service]\nEnvironment=HERMES_PLUGIN_PAYLOAD_MAX_CHARS=5000000\n' \
     > ~/.config/systemd/user/hermes-gateway.service.d/override.conf \
  && systemctl --user daemon-reload \
  && systemctl --user restart hermes-gateway
```

5,000,000 covers ten times the observed maximum. Any value above your largest
expected conversation works; the cap is read from the gateway process
environment on every hook call.

## Panels

- A summary band with live context KPIs and a token growth sparkline.
- An attempt list: numbered rows with timestamp, status dot, token delta, and
  a color-coded usage bar that breaks the request into prompt, tools, user,
  assistant, tool results, and other.
- A system prompt panel: classified sections with char counts and estimated
  tokens, a header share bar, and a ribbon per row.
- A tools panel: every schema sent, sized and colored, expandable to raw JSON.
- A messages panel: role, size, and expandable raw content.
- A compactions panel: what was compacted, tokens before and after, and
  messages removed.
- A raw capture panel with a copy button that puts the record JSON on the
  clipboard.
- Full-text search over retained captures, opened as an overlay.

## Privacy

Local storage only. The network, telemetry, third-party services,
credentials, shell, and self-updater all stay out. Stored content passes a
pattern redaction pass by default, and a credential-shaped dict key is
redacted even when it matches no pattern. The db file is owner-only.
Retention caps bound disk growth, and clear is one user gesture.

Disclosure: reads and stores conversation content, system prompts, tool
schemas, model and provider metadata, provider error text, and session ids
locally.

## Install

```bash
cp -r . ~/.hermes/plugins/hermes-context-monitor
hermes plugins enable hermes-context-monitor
```

Then enable the Desktop half in Settings, then Plugins, and open the Context
Monitor page.

## Configuration

Set under `plugins.entries.hermes-context-monitor.settings` in config.yaml.

| Key | Default | Meaning |
|---|---|---|
| `capture_enabled` | true | Register hooks and store records |
| `retention_requests` | 500 | Max stored requests |
| `retention_days` | 7 | Max record age in days |
| `max_total_bytes` | 524288000 | Total stored payload bytes cap |
| `redact_enabled` | true | Pattern redaction pass |
| `refetch_busy_ms` | 5000 | Busy poll floor for the desktop page |

## Development

Gates, in order:

```bash
/usr/bin/python3 -m pytest tests -q
hermes plugins validate . --install-deps
```

See `docs/DESIGN.md` for the design. The catalog entry lives at
`catalog/context-monitor.yaml`.

## License

MIT. See LICENSE.