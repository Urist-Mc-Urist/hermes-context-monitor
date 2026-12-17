# Hermes Context Monitor

A Hermes Desktop plugin that records what each turn sent to the model: the
system prompt, every tool schema, every message, and the provider's outcome.
It shows per-section token counts in a native desktop page. Capture runs
through the public observer hooks. Storage stays on the local machine.

![Context Monitor desktop page](docs/ui.png)

## Capture

It captures every provider attempt, including the main loop, retries,
auxiliary calls, and subagent sessions. Each record stores the system prompt,
tool schemas, and ordered messages. It also stores identity fields, usage,
finish reason, provider error text on failure, and a per-role token
breakdown. Response text is never captured.

## The hook payload cap

The host caps the hook request payload at 50,000 encoded chars by default
(`HERMES_PLUGIN_PAYLOAD_MAX_CHARS`). Past the cap the tool schemas and the
kwargs copy drop. The system prompt and messages survive, because the host
sends them as their own hook fields. An affected record sets a `truncated`
flag. The Tools panel shows which schemas are missing.

Measured on 2026-12-17: the cap fired at 133,118 encoded chars, and the
largest stored payload was 479,626. The command below writes a systemd
drop-in for the gateway unit, reloads, and restarts it. The restart
interrupts live agent sessions, so run it when no turn is mid-flight.

```bash
mkdir -p ~/.config/systemd/user/hermes-gateway.service.d \
  && printf '[Service]\nEnvironment=HERMES_PLUGIN_PAYLOAD_MAX_CHARS=5000000\n' \
     > ~/.config/systemd/user/hermes-gateway.service.d/override.conf \
  && systemctl --user daemon-reload \
  && systemctl --user restart hermes-gateway
```

5,000,000 covers ten times the observed maximum. Any value above your largest
expected conversation works. The gateway reads the env var on every hook call.

## Panels

- Summary band: live context KPIs and a token growth sparkline.
- Attempt list: numbered rows with timestamp, status dot, token delta, and a
  color-coded usage bar split by prompt, tools, user, assistant, tool results,
  and other.
- System prompt: classified sections with char counts and estimated tokens, a
  header share bar, and a ribbon per row.
- Tools: every schema sent, sized and colored, expandable to raw JSON.
- Messages: role, size, and expandable raw content.
- Compactions: what was compacted, tokens before and after, messages removed.
- Raw capture: the full record JSON with a copy button.
- Search: full-text over retained captures, opened as an overlay.

## Privacy

Storage is local only. No network, telemetry, third-party services,
credentials, shell, or self-updater. Stored content passes a pattern
redaction pass by default. A credential-shaped dict key is redacted even when
it matches no pattern. The db file is owner-only. Retention caps bound disk
growth, and clear is one user gesture.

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