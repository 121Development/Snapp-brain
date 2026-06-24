# brain-cli

A zero-dependency TypeScript CLI for an OKF-style personal-knowledge markdown
vault. Built on **Bun** + Node/Bun built-ins only — no npm packages, no YAML
library. The frontmatter parser and serializer are hand-rolled for the vault's
intentionally simple shape.

## Install / run

Requires [Bun](https://bun.sh) (>= 1.0). No `bun install` needed — there are no
dependencies.

Run from the **vault root** (the parent of `tools/`):

```bash
bun tools/brain.ts <verb> [args]
```

Every verb supports `--help`. Exit code is `0` on success, `1` on error.

```bash
bun tools/brain.ts --help          # top-level help
bun tools/brain.ts query --help    # per-verb help
```

The CLI resolves the vault root as the parent of `tools/`, so it works no
matter where you invoke it from.

## Frontmatter contract

Frontmatter is YAML but intentionally simple: **flat scalar keys** plus
**simple inline arrays**. Unknown keys are preserved on round-trip.

```markdown
---
id: idea-second-brain          # REQUIRED, immutable kebab slug
type: idea                     # REQUIRED, from the closed vocabulary
title: Building a Second Brain # recommended
summary: A short distillation. # recommended
created: 2026-06-21            # recommended, ISO YYYY-MM-DD
updated: 2026-06-21            # recommended, ISO YYYY-MM-DD
aliases: [PKM, Zettelkasten]   # optional, inline array
tags: [knowledge, system]      # optional, inline array
source: https://example.com    # optional, url
---

Body text begins here. Everything after the closing `---` is the body,
verbatim. Use `[[wikilinks]]` and `[[wikilinks|with alias]]`.
```

- **Required on every note:** `id` (immutable) and `type`.
- **Closed `type` vocabulary:** `person, company, project, idea, source, event,
  note, packet`. Default is `note`. (Kept in sync with `_schema/types.md`.)
- **Arrays** use inline syntax: `tags: [a, b, c]`.

The walker scans `.md` files recursively and always excludes `.git/`,
`.derived/`, and `node_modules/`. The append-only journal `log.md` is treated
as a journal, not a note.

## Verbs

### `capture` — create a note in `inbox/`

```bash
bun tools/brain.ts capture "Spaced repetition compounds knowledge over time" \
  --title "Spaced Repetition" --type idea --source https://example.com/sr
```

`id` becomes `<type>-<slug>`. The slug derives from `--title`, else from the
first words of the text, else a timestamp. `created`/`updated` are set to today.
Prints the created path and appends to `log.md`.

### `promote` — move a note out of `inbox/` into PARA

```bash
bun tools/brain.ts promote idea-spaced-repetition --to resources/ideas
bun tools/brain.ts promote inbox/my-note.md --to projects --type project
```

`--to` targets: `projects`, `areas`, `resources/people`, `resources/ideas`,
`resources/sources`, `resources/notes`. The `id` stays **stable**. `type` is
updated from the target's implied type (e.g. `resources/people → person`) or
from `--type`. `updated` is set to today. Prints the new path.

### `distill` — ensure a summary + report on progressive layers

```bash
bun tools/brain.ts distill idea-spaced-repetition
```

Ensures a `summary:` field exists (inserts an empty placeholder + a stderr hint
if missing). Reports whether the note has a summary and whether the body uses
progressive-summarization layers — bold (`**…**`) and highlight (`==…==`).
Fully deterministic; no network access.

### `query` — rank notes by relevance

```bash
bun tools/brain.ts query "spaced repetition" --limit 5
```

Ranks notes by weighted term frequency over title (×3), summary (×2), tags
(×2), and body (×1), with log dampening (BM25-lite spirit). Prints
`id · type · path · summary`. Always (re)writes `.derived/index.json` — a
regenerable array of `{id, type, title, summary, path, tags}` for every note.

### `lint` — health-check the vault

```bash
bun tools/brain.ts lint          # report only; exit 1 if errors found
bun tools/brain.ts lint --fix    # mechanically repair id/type
```

Reports: missing `id`; missing/invalid `type`; broken `[[wikilinks]]`; orphan
notes (no inbound **and** no outbound links); notes missing `summary`. Errors
(missing id, invalid type, broken links) drive the exit code; orphans and
missing summaries are warnings. `--fix` adds a missing `id` from the filename
slug and sets `type: note` when missing.

### `export` — emit an OKF copy

```bash
bun tools/brain.ts export
```

Copies the vault into `.derived/okf/`, converting every `[[wikilink]]` into an
OKF markdown link `[title](/relpath.md)` via the shared resolver. Unresolved
links degrade to plain alias text. The source vault is never modified.

## Wikilink resolution

`[[X]]` resolves to a note whose **filename-slug**, **`id`**, or **`title`**
equals `X` (case-insensitive). `[[X|alias]]` displays `alias`.

## Project files

| File             | Purpose                                                        |
| ---------------- | -------------------------------------------------------------- |
| `brain.ts`       | Dispatcher + all six verbs                                     |
| `lib.ts`         | Frontmatter parse/serialize, walk, slugify, log, wikilinks     |
| `package.json`   | `brain` bin mapping + per-verb scripts                         |
| `tsconfig.json`  | Strict TypeScript config                                       |
| `README.md`      | This file                                                      |
