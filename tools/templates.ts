/**
 * Canonical templates the `init` command writes when scaffolding a NEW vault.
 * These ship with the engine so a fresh clone can create an empty vault with
 * zero personal data.
 */

/** Directories that make up an empty vault (PARA + schema + derived). */
export const VAULT_DIRS = [
  "inbox",
  "projects",
  "areas",
  "resources/people",
  "resources/ideas",
  "resources/sources",
  "resources/notes",
  "archive",
  "_schema",
  ".derived",
];

/** Dirs that get a `.gitkeep` so they survive in git while empty. */
export const GITKEEP_DIRS = ["inbox", "archive", "resources/sources", "resources/notes", ".derived"];

export const TEMPLATE_TYPES = `---
id: schema-types
type: note
title: Type Vocabulary
summary: The closed list of note types. \`id\` and \`type\` are the only required frontmatter fields; default type is \`note\`.
tags: [schema]
---
# Type Vocabulary

Every note declares a \`type\` in frontmatter — the only classification the brain enforces (besides a stable \`id\`). Keep the list short; add a type only when a script needs to treat it differently.

| type | what it is | typical home |
|------|------------|--------------|
| \`person\` | a human being | \`resources/people/\` |
| \`company\` | an organization | \`resources/\` |
| \`project\` | short-term effort with a goal and an end | \`projects/\` |
| \`area\` | long-term responsibility, no end date | \`areas/\` |
| \`idea\` | an insight, thesis, framework | \`resources/ideas/\` |
| \`source\` | an ingested article, video, paper, bookmark | \`resources/sources/\` |
| \`event\` | something that happened at a time | anywhere |
| \`packet\` | a reusable work-product (notes, draft, deck) | anywhere |
| \`note\` | **default** — anything uncategorized | \`inbox/\` → \`resources/notes/\` |

Folder placement follows **actionability** (PARA); \`type\` is the orthogonal what-it-is axis.
`;

export const TEMPLATE_CONVENTIONS = `---
id: schema-conventions
type: note
title: Conventions
summary: How the vault is structured and maintained — ids, links, frontmatter, PARA placement, progressive summarization.
tags: [schema]
---
# Conventions

## Frontmatter contract
Required: \`id\`, \`type\`. Recommended: \`title\`, \`summary\`, \`created\`, \`updated\`. Optional: \`aliases\`, \`tags\`, \`source\`.
- **\`id\`** — immutable kebab slug, e.g. \`person-jane\`. Never changes on rename/move.
- **\`type\`** — from [[types]]. Default \`note\`.
- **\`summary\`** — the distilled one-line "zoom-out" (\`brain distill\` fills this).

## Links
Author in Obsidian \`[[wikilinks]]\`. \`brain export\` normalizes them to OKF \`[title](/path.md)\` for a portable bundle.

## PARA placement (by actionability)
**Project?** → **Area?** → **Resource?** → **Archive**. Everything lands in \`inbox/\` first; promote later.

## Progressive Summarization
Add value every time you touch a note: capture → **bold** the best → ==highlight== the best of that → write the one-line \`summary:\`.

## Layers
- **Source of truth:** every \`.md\` file here.
- **Disposable:** \`.derived/\` (search index, OKF export) — regenerated, never hand-edited.
`;

export const TEMPLATE_INDEX = `---
id: index
type: note
title: Brain
summary: Home of the second brain. Captures flow into inbox, get promoted into PARA, distilled over time, and queried back out.
tags: [moc]
---
# 🧠 Brain

External memory: **capture → organize (PARA) → distill → express.** The source of truth is plain markdown; everything in \`.derived/\` is disposable.

## Map
- **[[projects-index|Projects]]** — short-term, goal-bound
- **[[areas-index|Areas]]** — long-term responsibilities
- **[[resources-index|Resources]]** — people, ideas, sources, notes
- **inbox/** — unsorted captures · **archive/** — inactive

## Schema
[[types]] · [[conventions]]
`;

export const TEMPLATE_AREAS_INDEX = `---
id: areas-index
type: note
title: Areas
summary: Long-term responsibilities to maintain over time — no end date.
tags: [moc]
---
# Areas
`;

export const TEMPLATE_PROJECTS_INDEX = `---
id: projects-index
type: note
title: Projects
summary: Short-term efforts with a goal and an end.
tags: [moc]
---
# Projects
`;

export const TEMPLATE_RESOURCES_INDEX = `---
id: resources-index
type: note
title: Resources
summary: Topics, people, ideas, and sources that may be useful later.
tags: [moc]
---
# Resources

- [[areas-index|Areas]] · [[projects-index|Projects]]
`;

export const TEMPLATE_LOG = `# Brain Log

Append-only chronology of captures, promotions, distills, queries, and lints.

- vault initialized.
`;

export const TEMPLATE_GITIGNORE = `.derived/
`;
