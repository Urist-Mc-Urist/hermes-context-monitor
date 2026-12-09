# Documentation style

Governs `README.md`, `docs/`, `AGENTS.md`, docstrings, error messages and template text.
Every token is billed to the reader: optimise tokens per fact.

## Rules

1. One fact, once. Keep it where the reader needs it and point at the other copy.
2. Keys, ids and counts over sentences: `{"status":"refuted","s":0,"r":3}`.
3. Imperative or declarative. Claim first, then the number, path or command behind it.
4. Evidence or silence. A claim carries the command that produced it and its output.
5. Examples run, copied from a real session.
6. Name the file, the endpoint or the command.
7. One assertion per sentence. Split at `;` before adding a connector.
8. Name the inverse only when a reader could assume the opposite. One negation is a
   fact, two in a sentence is rhetoric (`negation-run`).
9. A review agent corrects a blatant error in place and names the line: a word spelled
   two ways inside one file's prose and citation, or a typo no reading rescues. Report
   numbers, prices, dates, units, paths, commands and claims without editing them.
10. Fix a finding by deleting the clause, splitting the sentence, or converting prose to
    a table row or `key: value` entry. Never swap a synonym, change punctuation, or
    lengthen a sentence to dodge a rule.

## Anti-patterns

| Anti-pattern | Specimen | Write instead | Severity |
|---|---|---|---|
| Inverse tail | `The lock is per process, not global.` | `The lock is per process.` | warning |
| Clause stacking | `X is Y; Z, so W is V.` | `X is Y. Z, so W.` | warning |
| Label then explanation | `Attribution: every revision names its author.` | `Every revision names its author.` | warning |
| Filler, hedges, boosters | `It is worth noting that writes are very fast.` | `Every write commits in 9 ms.` | warning |
| Pseudo-precision | `leverage`, `utilize`, `delve` | the verb naming it | warning |
| Long sentence or wall of text | 47 words (>40 cap), or 900 chars (>700 cap) | one assertion per line | warning |
| Bold over allowance | emphasis on every second line | plain sentences | warning |
| Interrogative heading | `## What this actually is` | `## Decisions` | warning |
| Two-beat contrast | `X is not a template, it's a contract.` | `Every message is a template.` | warning |
| Negation run | `Do not buy foam. No sheets either. Cut inserts.` | `Cut inserts from foam.` | warning |
| Closing flourish | `The report is the thing you read.` | `Start at the time log.` | warning |
| Prose in agent doc | `The ceiling is reached at 4 slots rather than 8.` | `\| 4 \| 126 \| ceiling \|` | warning |
| Dashes, decoration | em/en dash, rules, emoji, `!` | `:`, `,`, parentheses or nothing | error |
| Heading depth | `#### Limits` | `### Limits` | error |
| Broken link, over budget | `[spec](docs/spec.md)` missing, or file past cap | existing target, or cut/raise cap | error |

## Agent-to-agent documents

A document another agent reads is a lookup table: a table row, a key and a value, or a
fenced block. One assertion per line, with a number's unit and source on that line.
Set `legibility` in `docslop.toml` to flag prose lines on agent-facing paths.

## Severity and budgets

An error is a ban or a cap blown. A warning is a heuristic a human can justify.

```bash
docslop docs check --fail-on error
docslop docs check --format github  # annotations in a CI log
docslop html check --fail-on error  # templates: voice, emoji, balance
```

`[budgets]` in `docslop.toml` holds one token entry per file at `chars / 4`. Derive each
from `docslop docs budget --write`, and tighten it as files shrink.
