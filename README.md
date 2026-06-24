# 🧠 Snapp brain

A standalone, plain-text **personal knowledge base** you fully own. Your knowledge lives as Markdown files in a Git repo — readable in any editor, browsable in [Obsidian](https://obsidian.md), queryable from the terminal. Everything else (search index, graph, summaries) is a **disposable projection** regenerated from those files. No database is the source of truth. No lock-in.

It stands on three ideas that turn out to be one:

- **Karpathy's LLM-wiki** — an agent maintains a wiki of Markdown pages instead of re-deriving from raw docs.
- **Google's Open Knowledge Format (OKF)** — Markdown + YAML frontmatter as a portable knowledge bundle.
- **Tiago Forte's PARA + Progressive Summarization** — organize by actionability; distill notes over time.

## Principles

- **Markdown is the only source of truth.** Anything under `.derived/` is regenerable and disposable.
- **One writer.** You write; ingestion modules write only to a staging `inbox/`. Promotion into the curated tree is yours.
- **Engine and vault are separate.** This repo is *code only*. Your notes (and any sensitive data) live in a vault folder elsewhere, that you point `BRAIN_VAULT` at — so your data never enters this repo.
- **Standalone.** No external services required. AI features use *your own* API key; nothing phones home.

## Quick start

```sh
git clone git@github.com:121Development/Snapp-brain.git snapp-brain && cd snapp-brain
# requires Bun: https://bun.sh

cp .env.example .env                       # configure the engine
bun tools/brain.ts init ~/my-brain         # scaffold an empty vault
#   then edit .env → BRAIN_VAULT=~/my-brain

bun tools/brain.ts capture "my first note"
bun tools/brain.ts lint
```

Open your vault folder (e.g. `~/my-brain`) in Obsidian to browse and edit visually.

## The CLI

```sh
bun tools/brain.ts <verb>     # every verb supports --help
```

| verb | what it does |
|------|--------------|
| `init [path]` | scaffold a fresh empty vault (PARA dirs, schema, index/log) |
| `capture "<text>"` | drop a note into `inbox/` |
| `promote <ref> --to <target>` | move a note into the PARA tree |
| `distill <ref>` / `--all` | draft the one-line `summary:` (needs `ANTHROPIC_API_KEY`) |
| `query "<terms>"` | ranked search; (re)builds `.derived/index.json` |
| `lint [--fix] [--strict]` | health check: ids, types, links, orphans, summaries |
| `sync [module]` | run ingestion modules |
| `ingest` | the LLM curates inbox items into the wiki (summarize, type, tag, link, file, flag) |
| `review [--reason R]` | list curator-flagged notes (`#review`) to skim when you want |
| `ask "<q>" [--save]` | synthesize an answer from the vault; `--save` files it as a note |
| `autopilot` | sync modules + ingest — the hands-off loop (for cron) |
| `export` | emit an OKF bundle to `.derived/okf/` (standard markdown links) |

## Autonomous curation (the LLM maintains the wiki)

Per Karpathy's LLM-wiki, the model does the bookkeeping. Ingestion **modules** (and your manual `capture`) drop raw items into `inbox/`; then **`brain ingest`** has the LLM read each one and file it into the permanent wiki — writing the summary, assigning type + tags, cross-linking, rippling updates to related notes, and **flagging** anything uncertain. You stay the architect: source things, ask questions, and skim flags via **`brain review`** (or the `#review/*` tags in Obsidian). **`brain autopilot`** (sync + ingest) is the hands-off loop you put on a timer.

The model decides; file changes are applied deterministically and committed per item (if the vault is a git repo), so every autonomous edit is a diff you can review or revert. AI verbs (`distill`, `ingest`, `ask`) call the Anthropic API with your own `ANTHROPIC_API_KEY` (set `BRAIN_MODEL` to pick the model); everything else is fully offline.

## Vault structure (PARA)

Your vault — at `BRAIN_VAULT`, **not** this repo — looks like:

```
inbox/        capture lands here, unsorted
projects/     short-term, goal-bound
areas/        long-term responsibilities
resources/    people, ideas, sources, notes
archive/      inactive
_schema/      the type vocabulary + conventions
.derived/     disposable: search index, OKF export
```

Every note carries frontmatter with a stable `id` and a `type` (see `_schema/types.md`); notes link with `[[wikilinks]]`. Folder placement follows **actionability** (PARA); `type` is the orthogonal what-it-is axis.

## Ingestion modules (optional)

Drop a `tools/modules/<name>/module.ts` that exports a `manifest` and `read(): NormalizedRecord[]`. The shared ingest core writes results into `inbox/<name>/`, deduped on `(source, external_id)` — re-running never duplicates, and never clobbers a note you've already promoted. Bundled examples (optional): **hermes** (reads `~/.hermes` memory files) and **x-bookmarks** (via the `xurl` CLI).

## Requirements

- [Bun](https://bun.sh) — the runtime. **Zero npm dependencies.**
- *(optional)* `ANTHROPIC_API_KEY` — only for `distill` summaries.
- *(optional)* per-module tools, e.g. `xurl` for `x-bookmarks`.

## License

MIT © 2026 Erik Petter Eliasson
