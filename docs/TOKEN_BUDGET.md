# Token budget

Every surface an agent must read has a budget. `docslop docs tokens` measures it and
`docslop docs check` fails the file that blows it. The default is an approximation:
Python character count divided by four, rounded down. It has no upper-bound guarantee
for tokenizer counts. `--tokenizer tiktoken` requires the optional `tiktoken` package.
It uses `cl100k_base` with special-token strings treated as ordinary text.
`--tokenizer auto` falls back to `chars/4` when that package is absent.

Every markdown file takes the default of 900 tokens until `[budgets]` in `docslop.toml`
names it. The starter config that `docslop guides --config` writes raises three:

| Surface | Budget (tokens) | Why |
|---|---|---|
| `README.md` | 1300 | the only file a stranger reads |
| `AGENTS.md` | 1000 | loaded by every agent, every run |
| `docs/*.md` | 2000 | the register and this table |

## Rules

1. Say it once. A fact in the README and the register doc has two edit sites and two
   chances to drift.
2. Keys and counts over sentences.
3. No structure that carries no information: rules, decorative bold, nested scaffolding,
   emoji.
4. Bounded by default, complete on request: a list of ids by default, full statements
   behind a flag.
5. An input failure is one `error:` line naming the file, what failed and the offending
   value, then exit 2:
   `error: /path/to/docslop.toml: max_sentence_words needs an integer, got 'many'`.

## Measuring

```bash
docslop docs tokens                 # per-file count against its budget
docslop docs tokens --top 10        # the largest files
docslop docs budget --write         # re-derive every budget from the measured size
docslop docs check --tokens         # findings, then the token table
```

Run the checks from the project's gate script so a red doc fails the same gate as a red
test:

```bash
docslop docs check --fail-on error && docslop html check --fail-on error
```
