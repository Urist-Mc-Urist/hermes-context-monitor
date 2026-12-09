# Agent instructions

Rules for agents working in this repo.

## Gates

```bash
docslop docs check --fail-on error && docslop html check --fail-on error
/usr/bin/python3 -m pytest tests -q
hermes plugins validate . --install-deps
```

The active hermes venv carries no pytest, so the pytest gate pins
`/usr/bin/python3` (pytest 9.1.1, measured 2026-12-09).

Run the docslop gates before and after every change. Paste the exact command
and its real output as evidence. The pytest and validate gates activate with
the waves named in docs/DESIGN.md.

## Rules

* Strict docslop: an error or a warning rewrites the sentence. Do not skip a
  rule to go green. Do not grow a file to clear a finding. Do not rearrange
  words without changing meaning.
* No em dash or en dash. Headings at most `###`. One assertion per sentence.
* Numbers come from a run. A doc repeating a number changes in the same
  commit as the code.
* docs/DESIGN.md is the frozen design. Code follows it. A change of direction
  lands as a dated delta section in the doc.
* Plugin code touches public Hermes surfaces only: observer hooks, the
  `ctx` APIs, the Desktop Plugin SDK. No core patches, no runtime overrides.
* Tests use temp directories and fake payloads. A test never reads a live
  session database.
