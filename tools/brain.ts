#!/usr/bin/env bun
/**
 * brain — a zero-dependency personal-knowledge CLI over an OKF-style markdown vault.
 *
 * Usage: bun tools/brain.ts <verb> [args]
 *
 * Verbs: capture · promote · distill · query · lint · export
 * Every verb supports --help. Exit 0 on success, 1 on error.
 *
 * Dependencies: Bun + Node built-ins only. No npm packages.
 */

import * as path from "node:path";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import {
  NOTE_TYPES,
  DEFAULT_TYPE,
  DERIVED_DIR,
  VAULT_ROOT,
  type Frontmatter,
  type IndexedNote,
  type NoteType,
  type ParsedNote,
  appendLog,
  asArray,
  asString,
  buildLinkResolver,
  extractWikilinks,
  fileSlug,
  isValidType,
  loadVault,
  parseFrontmatter,
  serializeNote,
  slugify,
  todayIso,
  vaultRelative,
  walkMarkdown,
  expandHome,
} from "./lib.ts";
import { ingestRecords, type NormalizedRecord } from "./ingest.ts";
import { summarize, inferenceAvailable, complete } from "./inference.ts";
import { curate, pickContext, mockPlan, type CurationPlan } from "./curate.ts";
import {
  VAULT_DIRS,
  GITKEEP_DIRS,
  TEMPLATE_TYPES,
  TEMPLATE_CONVENTIONS,
  TEMPLATE_INDEX,
  TEMPLATE_AREAS_INDEX,
  TEMPLATE_PROJECTS_INDEX,
  TEMPLATE_RESOURCES_INDEX,
  TEMPLATE_LOG,
  TEMPLATE_GITIGNORE,
} from "./templates.ts";

// ---------------------------------------------------------------------------
// Tiny argument parser (no deps)
// ---------------------------------------------------------------------------

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Parse argv into positionals and flags.
 *   --flag value   -> flags.flag = "value"
 *   --flag         -> flags.flag = true (when next token is another flag or absent)
 *   --flag=value   -> flags.flag = "value"
 *
 * `booleanFlags` lists flags that never consume a following value (e.g. --fix).
 */
function parseArgs(argv: string[], booleanFlags: Set<string> = new Set()): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
        continue;
      }
      const name = body;
      if (booleanFlags.has(name)) {
        flags[name] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

/** Read a flag as a string, or undefined when absent/boolean-true. */
function flagStr(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function out(msg: string): void {
  process.stdout.write(msg + "\n");
}
function err(msg: string): void {
  process.stderr.write(msg + "\n");
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// PARA target -> implied type mapping
// ---------------------------------------------------------------------------

/** Valid `--to` destinations for `promote`, mapped to their implied type. */
const PROMOTE_TARGETS: Record<string, NoteType | null> = {
  projects: "project",
  areas: null, // areas hold ongoing responsibilities; no single implied type
  "resources/people": "person",
  "resources/ideas": "idea",
  "resources/sources": "source",
  "resources/notes": "note",
};

// ---------------------------------------------------------------------------
// Note resolution (path | slug | id)
// ---------------------------------------------------------------------------

/**
 * Resolve a user-supplied reference (a path, a filename slug, or an `id`) to an
 * absolute markdown path. Searches the whole vault. Throws when ambiguous or
 * not found.
 */
async function resolveNoteRef(ref: string): Promise<string> {
  // 1. Direct path (absolute or relative to cwd, or relative to vault root).
  for (const candidate of [ref, path.resolve(process.cwd(), ref), path.join(VAULT_ROOT, ref)]) {
    try {
      if (statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {
      // not a direct path; continue
    }
  }

  // 2. Match by id or filename slug across the vault.
  const refSlug = slugify(ref);
  const matches: string[] = [];
  const notes = await loadVault();
  for (const note of notes) {
    if (note.id && note.id.toLowerCase() === ref.toLowerCase()) {
      matches.push(note.path);
      continue;
    }
    if (fileSlug(note.path) === refSlug && refSlug.length > 0) {
      matches.push(note.path);
    }
  }

  const unique = [...new Set(matches)];
  if (unique.length === 1) return unique[0];
  if (unique.length === 0) {
    throw new UsageError(`No note found matching "${ref}" (tried path, id, and filename slug).`);
  }
  throw new UsageError(
    `Ambiguous reference "${ref}" matches multiple notes:\n  ${unique
      .map(vaultRelative)
      .join("\n  ")}`,
  );
}

// ---------------------------------------------------------------------------
// Shared note read/write
// ---------------------------------------------------------------------------

async function readNote(absPath: string): Promise<ParsedNote> {
  const text = await Bun.file(absPath).text();
  return parseFrontmatter(text);
}

async function writeNote(absPath: string, note: ParsedNote): Promise<void> {
  await Bun.write(absPath, serializeNote(note));
}

/** Set or insert a frontmatter key, maintaining insertion order. */
function setField(note: ParsedNote, key: string, value: Frontmatter[string]): void {
  if (!(key in note.frontmatter)) note.order.push(key);
  note.frontmatter[key] = value;
}

// ---------------------------------------------------------------------------
// Verb: capture
// ---------------------------------------------------------------------------

const CAPTURE_HELP = `brain capture "<text>" [--title T] [--source URL] [--type TYPE]

Create a new note in inbox/ from free text.

  --title T     Title for the note (drives slug + id). Optional.
  --source URL  Source URL stored in frontmatter. Optional.
  --type TYPE   One of: ${NOTE_TYPES.join(", ")}. Default: ${DEFAULT_TYPE}.

The note id is "<type>-<slug>", where slug derives from the title, else the
first words of the text, else a timestamp. created/updated are set to today.
Prints the created path and appends a line to log.md.`;

async function cmdCapture(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(CAPTURE_HELP);
    return 0;
  }

  const text = args.positionals[0];
  if (!text || text.trim().length === 0) {
    throw new UsageError('capture requires text: brain capture "<text>" [...flags]');
  }

  const title = flagStr(args, "title");
  const source = flagStr(args, "source");
  const typeRaw = flagStr(args, "type") ?? DEFAULT_TYPE;
  const type: NoteType = isValidType(typeRaw) ? typeRaw : DEFAULT_TYPE;
  if (!isValidType(typeRaw)) {
    err(`warning: unknown type "${typeRaw}", falling back to "${DEFAULT_TYPE}".`);
  }

  // Slug precedence: title -> first words of text -> timestamp.
  let slug = title ? slugify(title) : "";
  if (slug.length === 0) slug = slugify(text, 6);
  if (slug.length === 0) {
    slug = new Date().toISOString().replace(/[:.]/g, "-").toLowerCase();
  }

  const id = `${type}-${slug}`;
  const today = todayIso();

  const frontmatter: Frontmatter = {
    id,
    type,
    title: title ?? deriveTitle(text),
    created: today,
    updated: today,
  };
  const order = ["id", "type", "title", "created", "updated"];
  if (source) {
    frontmatter.source = source;
    order.push("source");
  }

  const note: ParsedNote = { frontmatter, order, body: text.trim(), hadFrontmatter: true };

  const inboxDir = path.join(VAULT_ROOT, "inbox");
  mkdirSync(inboxDir, { recursive: true });
  const dest = uniquePath(path.join(inboxDir, `${slug}.md`));

  await writeNote(dest, note);
  await appendLog("capture", `${id} -> ${vaultRelative(dest)}`);

  out(dest);
  return 0;
}

/** Derive a short human title from free text (first sentence/clause, capped). */
function deriveTitle(text: string): string {
  const firstLine = text.trim().split(/\n/)[0];
  const words = firstLine.split(/\s+/).slice(0, 10).join(" ");
  return words.length > 0 ? words : "Untitled";
}

/** Avoid clobbering an existing file by appending -2, -3, ... */
function uniquePath(desired: string): string {
  const dir = path.dirname(desired);
  const ext = path.extname(desired);
  const base = path.basename(desired, ext);
  let candidate = desired;
  let n = 2;
  while (fileExistsSync(candidate)) {
    candidate = path.join(dir, `${base}-${n}${ext}`);
    n++;
  }
  return candidate;
}

function fileExistsSync(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Verb: promote
// ---------------------------------------------------------------------------

const PROMOTE_HELP = `brain promote <path-or-slug-or-id> --to <target> [--type TYPE]

Move a note out of inbox/ into a PARA destination, keeping its id stable.

  --to <target>   One of:
                    ${Object.keys(PROMOTE_TARGETS).join(", ")}
  --type TYPE     Override the note type. Otherwise the --to target's implied
                  type is applied (e.g. resources/people -> person).

Sets updated to today, appends to log.md, prints the new path.`;

async function cmdPromote(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(PROMOTE_HELP);
    return 0;
  }

  const ref = args.positionals[0];
  if (!ref) throw new UsageError("promote requires a <path-or-slug-or-id>. See --help.");

  const target = flagStr(args, "to");
  if (!target) {
    throw new UsageError(`promote requires --to <target>. Valid: ${Object.keys(PROMOTE_TARGETS).join(", ")}`);
  }
  if (!(target in PROMOTE_TARGETS)) {
    throw new UsageError(
      `Invalid --to "${target}". Valid: ${Object.keys(PROMOTE_TARGETS).join(", ")}`,
    );
  }

  const srcPath = await resolveNoteRef(ref);
  const note = await readNote(srcPath);

  // Determine the new type: explicit --type wins, else implied by target.
  const typeFlag = flagStr(args, "type");
  let newType: string | undefined;
  if (typeFlag) {
    if (!isValidType(typeFlag)) {
      throw new UsageError(`Invalid --type "${typeFlag}". Valid: ${NOTE_TYPES.join(", ")}`);
    }
    newType = typeFlag;
  } else {
    const implied = PROMOTE_TARGETS[target];
    if (implied) newType = implied;
  }

  if (newType) setField(note, "type", newType);
  setField(note, "updated", todayIso());

  // id MUST remain stable — we never touch it here.
  const targetDir = path.join(VAULT_ROOT, ...target.split("/"));
  mkdirSync(targetDir, { recursive: true });
  const dest = uniquePath(path.join(targetDir, path.basename(srcPath)));

  await writeNote(dest, note);

  // Remove the original only after the destination is safely written.
  if (path.resolve(dest) !== path.resolve(srcPath)) {
    rmSync(srcPath);
  }

  const id = asString(note.frontmatter.id) || "(no-id)";
  await appendLog("promote", `${id}: ${vaultRelative(srcPath)} -> ${vaultRelative(dest)}`);
  out(dest);
  return 0;
}

// ---------------------------------------------------------------------------
// Verb: distill
// ---------------------------------------------------------------------------

const DISTILL_HELP = `brain distill <ref> | --all [--force]

Fill a note's summary: field — the progressive-summarization "zoom-out" line.
With ANTHROPIC_API_KEY set (environment or <repo>/.env), it drafts a one-line
summary from the body via the project-local inference module. Without a key, it
inserts an empty placeholder. Reports bold (**) / highlight (==) layers too.

  <ref>     A note path, slug, or id.
  --all     Distill every note missing a summary (one API call each — use with care).
  --force   Re-draft even when a summary already exists.

Appends to log.md.`;

function reportDistill(absPath: string, note: ParsedNote, status: string): void {
  const hasBold = /\*\*[^*]+\*\*/.test(note.body);
  const hasHighlight = /==[^=]+==/.test(note.body);
  out(`note:      ${vaultRelative(absPath)}`);
  out(`summary:   ${status}`);
  out(`layers:    ${hasBold || hasHighlight ? "yes" : "no"}  (bold ** = ${hasBold ? "yes" : "no"}, highlight == = ${hasHighlight ? "yes" : "no"})`);
}

async function cmdDistill(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(DISTILL_HELP);
    return 0;
  }

  const all = args.flags.all === true;
  const force = args.flags.force === true;

  // Resolve targets.
  let targets: string[];
  if (all) {
    const notes = await loadVault();
    targets = notes.filter((n) => force || asString(n.summary).trim().length === 0).map((n) => n.path);
  } else {
    const ref = args.positionals[0];
    if (!ref) throw new UsageError("distill requires a <ref> or --all. See --help.");
    targets = [await resolveNoteRef(ref)];
  }

  const useAI = inferenceAvailable();
  if (all) {
    out(
      `distilling ${targets.length} note(s)` +
        (useAI
          ? " with AI summaries."
          : " (offline: placeholders only — set ANTHROPIC_API_KEY to draft)."),
    );
  }

  let drafted = 0;
  let placeholders = 0;
  let present = 0;

  for (const absPath of targets) {
    const note = await readNote(absPath);
    const existing = asString(note.frontmatter.summary).trim();

    if (existing.length > 0 && !force) {
      present++;
      if (!all) reportDistill(absPath, note, "present");
      continue;
    }

    if (useAI) {
      try {
        const draft = await summarize(note.body);
        if (draft.length > 0) {
          setField(note, "summary", draft);
          await writeNote(absPath, note);
          drafted++;
          if (!all) reportDistill(absPath, note, "drafted (review/refine)");
          continue;
        }
      } catch (e) {
        err(`warn: AI summary failed for ${vaultRelative(absPath)} (${e instanceof Error ? e.message : String(e)}).`);
      }
    }

    // Offline / failure fallback: ensure the field exists as an empty placeholder.
    if (!("summary" in note.frontmatter) || existing.length === 0) {
      setField(note, "summary", "");
      await writeNote(absPath, note);
    }
    placeholders++;
    if (!all) {
      err("hint: set ANTHROPIC_API_KEY to auto-draft, or fill summary: in yourself.");
      reportDistill(absPath, note, "placeholder added");
    }
  }

  if (all) out(`done: ${drafted} drafted, ${placeholders} placeholder, ${present} already had summaries.`);
  await appendLog(
    "distill",
    all
      ? `--all: ${drafted} drafted, ${placeholders} placeholder, ${present} present (${targets.length} targets)`
      : `${drafted} drafted, ${placeholders} placeholder, ${present} present`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// Verb: query
// ---------------------------------------------------------------------------

const QUERY_HELP = `brain query "<terms>" [--limit N]

Rank notes by weighted term frequency across title (x3), summary (x2),
tags (x2), and body (x1). Prints the top N (default 10) as:
  id · type · path · summary

Always (re)writes .derived/index.json — a regenerable array of
{id, type, title, summary, path, tags} for every note.`;

interface RankedResult {
  note: IndexedNote;
  score: number;
}

async function cmdQuery(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(QUERY_HELP);
    return 0;
  }

  const terms = args.positionals[0];
  if (!terms || terms.trim().length === 0) {
    throw new UsageError('query requires search terms: brain query "<terms>" [--limit N]');
  }

  const limitRaw = flagStr(args, "limit");
  let limit = 10;
  if (limitRaw !== undefined) {
    const parsed = Number.parseInt(limitRaw, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new UsageError(`--limit must be a positive integer, got "${limitRaw}".`);
    }
    limit = parsed;
  }

  const notes = await loadVault();

  // Always regenerate the index, regardless of whether there are matches.
  await writeIndex(notes);

  const queryTerms = tokenize(terms);
  const ranked: RankedResult[] = [];

  for (const note of notes) {
    const score = scoreNote(note, queryTerms);
    if (score > 0) ranked.push({ note, score });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Stable tiebreak by path for deterministic output.
    return a.note.path.localeCompare(b.note.path);
  });

  const top = ranked.slice(0, limit);

  if (top.length === 0) {
    out(`No matches for "${terms}". Indexed ${notes.length} note(s) -> ${vaultRelative(path.join(DERIVED_DIR, "index.json"))}`);
    return 0;
  }

  for (const { note, score } of top) {
    const id = note.id || "(no-id)";
    const type = note.type || "(no-type)";
    const summary = note.summary || "—";
    out(`${id} · ${type} · ${vaultRelative(note.path)} · ${summary}   [score ${score.toFixed(2)}]`);
  }
  return 0;
}

/** Split text into lowercased alphanumeric tokens. */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

/**
 * Weighted term-frequency score. Each query term contributes its count in a
 * field times the field weight. A small log dampening keeps a single
 * keyword-stuffed field from dominating (BM25-lite spirit, zero deps).
 */
function scoreNote(note: IndexedNote, queryTerms: string[]): number {
  if (queryTerms.length === 0) return 0;

  const fields: Array<{ tokens: string[]; weight: number }> = [
    { tokens: tokenize(note.title), weight: 3 },
    { tokens: tokenize(note.summary), weight: 2 },
    { tokens: tokenize(note.tags.join(" ")), weight: 2 },
    { tokens: tokenize(note.body), weight: 1 },
  ];

  let score = 0;
  for (const term of queryTerms) {
    for (const field of fields) {
      const tf = field.tokens.filter((t) => t === term).length;
      if (tf > 0) {
        // 1 + ln(tf) dampening so additional repeats matter less.
        score += field.weight * (1 + Math.log(tf));
      }
    }
  }
  return score;
}

interface IndexEntry {
  id: string;
  type: string;
  title: string;
  summary: string;
  path: string;
  tags: string[];
}

/** Write `.derived/index.json` as the regenerable note index. */
async function writeIndex(notes: IndexedNote[]): Promise<void> {
  mkdirSync(DERIVED_DIR, { recursive: true });
  const entries: IndexEntry[] = notes.map((n) => ({
    id: n.id,
    type: n.type,
    title: n.title,
    summary: n.summary,
    path: vaultRelative(n.path),
    tags: n.tags,
  }));
  await Bun.write(path.join(DERIVED_DIR, "index.json"), JSON.stringify(entries, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Verb: lint
// ---------------------------------------------------------------------------

const LINT_HELP = `brain lint [--fix]

Scan every note and report:
  - missing id
  - missing/invalid type (not in the closed vocabulary)
  - broken [[wikilinks]] (no note whose filename-slug, id, or title matches)
  - orphan notes (no inbound AND no outbound links)
  - notes missing summary

With --fix, mechanically repairs: adds a missing id from the filename slug and
sets type: note when missing. Appends to log.md.

Without --fix, exits 1 if any *errors* (missing id, invalid type, broken links)
are found. Warnings (orphans, missing summary) do not affect the exit code.`;

interface LintReport {
  missingId: IndexedNote[];
  invalidType: Array<{ note: IndexedNote; found: string }>;
  brokenLinks: Array<{ note: IndexedNote; target: string }>;
  orphans: IndexedNote[];
  missingSummary: IndexedNote[];
}

async function cmdLint(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(LINT_HELP);
    return 0;
  }

  const fix = args.flags.fix === true;
  const strict = args.flags.strict === true;
  // inbox/ is staging, not curated truth — suppress orphan/no-summary WARNINGS
  // there unless --strict. Errors (id/type/broken links) always apply everywhere.
  const isStaging = (p: string): boolean => vaultRelative(p).startsWith("inbox/");
  const notes = await loadVault();
  const resolve = buildLinkResolver(notes);

  const report: LintReport = {
    missingId: [],
    invalidType: [],
    brokenLinks: [],
    orphans: [],
    missingSummary: [],
  };

  // Inbound link tracking for orphan detection.
  const hasInbound = new Set<string>(); // note.path values with >=1 inbound link
  const hasOutbound = new Set<string>(); // note.path values with >=1 resolved outbound link

  // First pass: links + per-note field checks.
  for (const note of notes) {
    const links = extractWikilinks(note.body);
    for (const link of links) {
      const target = resolve(link.target);
      if (target) {
        hasOutbound.add(note.path);
        hasInbound.add(target.path);
      } else {
        report.brokenLinks.push({ note, target: link.target });
      }
    }

    if (!note.id || note.id.trim().length === 0) report.missingId.push(note);
    if (!note.type || note.type.trim().length === 0) {
      report.invalidType.push({ note, found: "(missing)" });
    } else if (!isValidType(note.type)) {
      report.invalidType.push({ note, found: note.type });
    }
    if ((strict || !isStaging(note.path)) && (!note.summary || note.summary.trim().length === 0)) {
      report.missingSummary.push(note);
    }
  }

  // Orphans: no inbound AND no outbound resolved links (staging suppressed unless --strict).
  for (const note of notes) {
    if (!hasInbound.has(note.path) && !hasOutbound.has(note.path) && (strict || !isStaging(note.path))) {
      report.orphans.push(note);
    }
  }

  // --fix pass: repair missing id + missing type, then re-evaluate counts.
  let fixedIds = 0;
  let fixedTypes = 0;
  if (fix) {
    for (const note of notes) {
      let changed = false;
      const parsed = await readNote(note.path);

      if (!asString(parsed.frontmatter.id).trim()) {
        setField(parsed, "id", fileSlug(note.path) || slugify(path.basename(note.path, ".md")) || "note");
        fixedIds++;
        changed = true;
      }
      if (!asString(parsed.frontmatter.type).trim()) {
        setField(parsed, "type", DEFAULT_TYPE);
        fixedTypes++;
        changed = true;
      }
      if (changed) await writeNote(note.path, parsed);
    }
  }

  // ---- Report ----
  printLintReport(report, notes.length);

  if (fix) {
    out("");
    out(`fix: added ${fixedIds} id(s), set ${fixedTypes} type(s) to "${DEFAULT_TYPE}".`);
    await appendLog("lint", `--fix: ${fixedIds} ids, ${fixedTypes} types repaired across ${notes.length} notes`);
  } else {
    await appendLog(
      "lint",
      `scanned ${notes.length} notes: ${report.missingId.length} missing-id, ${report.invalidType.length} bad-type, ${report.brokenLinks.length} broken-links, ${report.orphans.length} orphans, ${report.missingSummary.length} no-summary`,
    );
  }

  // Errors after a fix are largely resolved for id/type; recompute error count.
  const remainingErrors = fix
    ? report.invalidType.filter((x) => x.found !== "(missing)").length + report.brokenLinks.length
    : report.missingId.length + report.invalidType.length + report.brokenLinks.length;

  if (!fix && remainingErrors > 0) return 1;
  return 0;
}

function printLintReport(report: LintReport, total: number): void {
  out(`Linted ${total} note(s).`);
  out("");

  section("Missing id (ERROR)", report.missingId.map((n) => vaultRelative(n.path)));
  section(
    "Missing/invalid type (ERROR)",
    report.invalidType.map((x) => `${vaultRelative(x.note.path)} — type=${x.found}`),
  );
  section(
    "Broken wikilinks (ERROR)",
    report.brokenLinks.map((x) => `${vaultRelative(x.note.path)} — [[${x.target}]]`),
  );
  section("Orphan notes (warning)", report.orphans.map((n) => vaultRelative(n.path)));
  section("Missing summary (warning)", report.missingSummary.map((n) => vaultRelative(n.path)));

  const errorCount = report.missingId.length + report.invalidType.length + report.brokenLinks.length;
  const warnCount = report.orphans.length + report.missingSummary.length;
  out(`Totals: ${errorCount} error(s), ${warnCount} warning(s).`);
}

function section(title: string, items: string[]): void {
  out(`## ${title}: ${items.length}`);
  for (const item of items) out(`  - ${item}`);
  if (items.length === 0) out("  (none)");
  out("");
}

// ---------------------------------------------------------------------------
// Verb: export
// ---------------------------------------------------------------------------

const EXPORT_HELP = `brain export

Copy the vault into .derived/okf/, converting every [[wikilink]] into an OKF
markdown link [title](/relpath.md) resolved via the shared wikilink resolver.
Unresolved links are left as plain text of their alias. The source vault is
never modified.`;

async function cmdExport(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(EXPORT_HELP);
    return 0;
  }

  const notes = await loadVault();
  const resolve = buildLinkResolver(notes);

  const okfRoot = path.join(DERIVED_DIR, "okf");
  // Clean any prior export so stale files never linger.
  try {
    rmSync(okfRoot, { recursive: true, force: true });
  } catch {
    // Nothing to remove — fine.
  }
  mkdirSync(okfRoot, { recursive: true });

  let written = 0;
  for (const srcAbs of walkMarkdown(VAULT_ROOT)) {
    const rel = vaultRelative(srcAbs);
    // Skip anything already inside .derived (defensive; walk already excludes it).
    if (rel.startsWith(".derived/")) continue;

    const original = await Bun.file(srcAbs).text();
    const converted = convertWikilinks(original, resolve);

    const destAbs = path.join(okfRoot, rel);
    mkdirSync(path.dirname(destAbs), { recursive: true });
    await Bun.write(destAbs, converted);
    written++;
  }

  await appendLog("export", `wrote ${written} file(s) to ${vaultRelative(okfRoot)}`);
  out(`Exported ${written} file(s) to ${vaultRelative(okfRoot)}`);
  return 0;
}

/**
 * Replace every `[[X]]` / `[[X|alias]]` with `[alias](/relpath.md)` when X
 * resolves; otherwise leave the alias text alone (no dangling links in output).
 */
function convertWikilinks(text: string, resolve: (t: string) => IndexedNote | null): string {
  return text.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_full, rawTarget: string, rawAlias?: string) => {
    const target = rawTarget.trim();
    const alias = (rawAlias ?? rawTarget).trim();
    const note = resolve(target);
    if (!note) return alias; // unresolved -> plain text, never a broken link
    const rel = vaultRelative(note.path);
    return `[${alias}](/${rel})`;
  });
}

// ---------------------------------------------------------------------------
// Verb: sync (run ingestion modules)
// ---------------------------------------------------------------------------

const SYNC_HELP = `brain sync [module] [--dry-run]

Run ingestion modules under tools/modules/*. Each module reads an external
source (e.g. Hermes memory files) and the shared ingest core writes the results
idempotently into inbox/<source>/, deduped by (source, external_id).

  module       Run only the named module (e.g. "hermes"). Omit to run all enabled.
  --dry-run    Read and report record counts without writing anything.

Re-running is safe: unchanged records are skipped, and notes you've already
promoted out of inbox/ are never overwritten.`;

interface BrainModule {
  manifest?: { id?: string; enabled?: boolean };
  read?: () => Promise<NormalizedRecord[]>;
}

async function cmdSync(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(SYNC_HELP);
    return 0;
  }

  const only = args.positionals[0];
  const dryRun = args.flags["dry-run"] === true;
  const modulesDir = path.join(import.meta.dir, "modules");

  let names: string[] = [];
  try {
    names = readdirSync(modulesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    err(`no modules directory at ${modulesDir}`);
    return 1;
  }

  let ran = 0;
  for (const name of names) {
    if (only && name !== only) continue;
    const modPath = path.join(modulesDir, name, "module.ts");
    if (!fileExistsSync(modPath)) continue;

    const mod = (await import(modPath)) as BrainModule;
    if (typeof mod.read !== "function") {
      err(`- ${name}: no read() export, skipping`);
      continue;
    }
    if (mod.manifest?.enabled === false && !only) {
      out(`- ${name}: disabled, skipping`);
      continue;
    }

    const records = await mod.read();
    if (dryRun) {
      out(`- ${name}: ${records.length} record(s) [dry-run]`);
      ran++;
      continue;
    }
    const r = await ingestRecords(records);
    out(
      `- ${name}: ${records.length} read -> ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged`,
    );
    ran++;
  }

  if (only && ran === 0) {
    err(`no module named "${only}" under ${modulesDir}`);
    return 1;
  }
  if (ran === 0) out("no modules ran.");
  return 0;
}

// ---------------------------------------------------------------------------
// Verb: init (scaffold a fresh vault)
// ---------------------------------------------------------------------------

const INIT_HELP = `brain init [path] [--force]

Scaffold a fresh, empty vault: the PARA directories, _schema (types + conventions),
index.md and log.md. Refuses to write into a directory that already contains notes
unless --force (and even then it never overwrites an existing file). If [path] is
omitted, uses BRAIN_VAULT.

After init, point the engine at it:  BRAIN_VAULT=<path>  (in .env or the environment).`;

async function cmdInit(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(INIT_HELP);
    return 0;
  }

  const raw = args.positionals[0];
  const target = raw ? path.resolve(expandHome(raw)) : VAULT_ROOT;
  const force = args.flags.force === true;

  // Safety: never scaffold over an existing populated vault unless forced.
  const existing = existsSync(target) ? walkMarkdown(target) : [];
  if (existing.length > 0 && !force) {
    err(
      `refuse: ${target} already contains ${existing.length} note(s). ` +
        `Use --force to add scaffolding without overwriting existing files.`,
    );
    return 1;
  }

  for (const d of VAULT_DIRS) mkdirSync(path.join(target, d), { recursive: true });
  for (const d of GITKEEP_DIRS) {
    const k = path.join(target, d, ".gitkeep");
    if (!existsSync(k)) await Bun.write(k, "");
  }

  const files: [string, string][] = [
    ["_schema/types.md", TEMPLATE_TYPES],
    ["_schema/conventions.md", TEMPLATE_CONVENTIONS],
    ["index.md", TEMPLATE_INDEX],
    ["areas/index.md", TEMPLATE_AREAS_INDEX],
    ["projects/index.md", TEMPLATE_PROJECTS_INDEX],
    ["resources/index.md", TEMPLATE_RESOURCES_INDEX],
    ["log.md", TEMPLATE_LOG],
    [".gitignore", TEMPLATE_GITIGNORE],
  ];
  let wrote = 0;
  for (const [rel, content] of files) {
    const p = path.join(target, rel);
    if (!existsSync(p)) {
      await Bun.write(p, content);
      wrote++;
    }
  }

  out(`Initialized vault at ${target}`);
  out(`  ${VAULT_DIRS.length} directories, ${wrote} files written.`);
  out(`Next: set BRAIN_VAULT=${target} in the engine's .env, then: bun tools/brain.ts capture "first note".`);
  return 0;
}

// ---------------------------------------------------------------------------
// Curation: apply an LLM (or mock) CurationPlan to the vault (deterministic)
// ---------------------------------------------------------------------------

async function loadSchema(): Promise<string> {
  let s = "";
  for (const f of ["_schema/conventions.md", "_schema/types.md"]) {
    try {
      s += (await Bun.file(path.join(VAULT_ROOT, f)).text()) + "\n\n";
    } catch {
      // schema file absent — fine
    }
  }
  return s;
}

/** Commit the vault after an ingest, if (and only if) the vault is a git repo. */
function gitCommitVault(message: string): void {
  try {
    const probe = Bun.spawnSync(["git", "-C", VAULT_ROOT, "rev-parse", "--is-inside-work-tree"]);
    if (probe.exitCode !== 0) return; // not a git repo — skip silently
    Bun.spawnSync(["git", "-C", VAULT_ROOT, "add", "-A"]);
    Bun.spawnSync(["git", "-C", VAULT_ROOT, "commit", "-q", "-m", message]);
  } catch {
    // git unavailable — skip
  }
}

/** Apply a CurationPlan: file the inbox note into PARA, weave links, ripple to related notes, log. */
async function applyCuration(srcPath: string, plan: CurationPlan): Promise<string[]> {
  const effects: string[] = [];
  const note = await readNote(srcPath);
  const today = todayIso();

  setField(note, "summary", plan.summary);
  setField(note, "type", isValidType(plan.type) ? plan.type : DEFAULT_TYPE);
  setField(note, "updated", today);

  const reviewTags = plan.flags.map((f) => `review/${f.reason}`);
  const tags = [...new Set([...asArray(note.frontmatter.tags), ...plan.tags, ...reviewTags])];
  setField(note, "tags", tags);

  if (plan.flags.length > 0) {
    setField(note, "review", plan.flags.map((f) => f.reason).join(", "));
    effects.push(`flagged: ${plan.flags.map((f) => f.reason).join("/")}`);
  } else if ("review" in note.frontmatter) {
    delete note.frontmatter.review;
    note.order = note.order.filter((k) => k !== "review");
  }

  const links = plan.links.filter((l) => l && l.length > 0);
  if (links.length > 0 && !/(^|\n)Related:/.test(note.body)) {
    note.body = `${note.body.trim()}\n\nRelated: ${links.map((l) => `[[${l}]]`).join(" · ")}`;
  }

  // File into the PARA destination, keeping the id stable.
  const destDir = path.join(VAULT_ROOT, plan.destination);
  mkdirSync(destDir, { recursive: true });
  const destPath = uniquePath(path.join(destDir, path.basename(srcPath)));
  await writeNote(destPath, note);
  if (path.resolve(destPath) !== path.resolve(srcPath)) rmSync(srcPath, { force: true });
  effects.push(`filed -> ${vaultRelative(destPath)} (${asString(note.frontmatter.type)})`);

  // The multi-page ripple: append a back-linked line to each related note.
  const selfId = asString(note.frontmatter.id);
  for (const rel of plan.related) {
    let relPath: string;
    try {
      relPath = await resolveNoteRef(rel.id);
    } catch {
      continue; // unknown related id — skip rather than fabricate
    }
    const relNote = await readNote(relPath);
    const line = rel.addition.replace(/\s+/g, " ").trim();
    if (line && !relNote.body.includes(line)) {
      relNote.body = `${relNote.body.trim()}\n- ${line} ([[${selfId}]])`;
      setField(relNote, "updated", today);
      await writeNote(relPath, relNote);
      effects.push(`updated -> ${vaultRelative(relPath)}`);
    }
  }

  await appendLog(
    "ingest",
    `${selfId}: filed ${plan.destination}, ${plan.related.length} related, conf ${plan.confidence.toFixed(2)}` +
      (plan.flags.length ? `, FLAGS ${plan.flags.map((f) => f.reason).join("/")}` : ""),
  );
  return effects;
}

// ---------------------------------------------------------------------------
// Verb: ingest (the LLM wiki-maintainer pass — Karpathy's ingest)
// ---------------------------------------------------------------------------

const INGEST_HELP = `brain ingest [--limit N] [--dry-run] [--mock]

The LLM curates inbox items into the permanent wiki: summarizes, types, tags,
cross-links, files into PARA, ripples updates to related notes, and flags the
uncertain ones (see 'brain review'). The model decides; file changes are applied
deterministically and (if the vault is a git repo) committed per item.

  --limit N    process at most N inbox items
  --dry-run    show the plan(s) without writing anything
  --mock       deterministic heuristic instead of the LLM (offline test)

Needs ANTHROPIC_API_KEY unless --mock.`;

async function cmdIngest(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(INGEST_HELP);
    return 0;
  }
  const limitRaw = flagStr(args, "limit");
  const limit = limitRaw ? Math.max(1, parseInt(limitRaw, 10) || 0) : Infinity;
  const dry = args.flags["dry-run"] === true;
  const mock = args.flags.mock === true;

  const all = await loadVault();
  const inbox = all.filter((n) => n.path.split("/").includes("inbox"));
  if (inbox.length === 0) {
    out("inbox empty — nothing to ingest.");
    return 0;
  }
  if (!inferenceAvailable() && !mock) {
    err("ingest needs ANTHROPIC_API_KEY (the LLM curates). Set it in .env, or use --mock to test the apply pipeline offline.");
    return 1;
  }

  const schema = await loadSchema();
  const targets = inbox.slice(0, limit === Infinity ? inbox.length : limit);
  out(`ingesting ${targets.length} inbox item(s)${mock ? " [mock]" : ""}${dry ? " [dry-run]" : ""}...`);

  let filed = 0;
  let flagged = 0;
  let failed = 0;
  for (const note of targets) {
    let plan: CurationPlan;
    try {
      plan = mock ? mockPlan(note) : await curate(note, pickContext(note, all), schema);
    } catch (e) {
      err(`  skip ${note.id}: ${e instanceof Error ? e.message : String(e)}`);
      failed++;
      continue;
    }

    if (dry) {
      out(
        `  ${note.id} -> ${plan.destination} (${plan.type}, conf ${plan.confidence.toFixed(2)})` +
          (plan.flags.length ? ` FLAGS: ${plan.flags.map((f) => f.reason).join(", ")}` : ""),
      );
      out(`     summary: ${plan.summary}`);
      continue;
    }

    const effects = await applyCuration(note.path, plan);
    filed++;
    if (plan.flags.length) flagged++;
    out(`  ${note.id}: ${effects.join("; ")}`);
    gitCommitVault(`ingest: ${note.id}`);
  }

  if (!dry) out(`done: ${filed} filed, ${flagged} flagged, ${failed} failed.`);
  return 0;
}

// ---------------------------------------------------------------------------
// Verb: review (list curator-flagged notes — pull-based, never forced)
// ---------------------------------------------------------------------------

const REVIEW_HELP = `brain review [--reason R]

List notes the curator flagged (review: frontmatter / #review tags) so you can skim
them when you want. Nothing forces you to act. --reason filters to one flag kind.`;

async function cmdReview(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(REVIEW_HELP);
    return 0;
  }
  const only = flagStr(args, "reason");
  const notes = await loadVault();
  const flagged = notes.filter(
    (n) => asString(n.frontmatter.review).trim().length > 0 || n.tags.some((t) => t.startsWith("review/")),
  );
  const rows = only
    ? flagged.filter((n) => asString(n.frontmatter.review).includes(only) || n.tags.includes(`review/${only}`))
    : flagged;

  if (rows.length === 0) {
    out(only ? `no notes flagged "${only}".` : "no flagged notes.");
    return 0;
  }
  out(`${rows.length} flagged note(s):`);
  for (const n of rows) {
    const why = asString(n.frontmatter.review) || n.tags.filter((t) => t.startsWith("review/")).join(", ");
    out(`  [${why}] ${vaultRelative(n.path)} — ${n.title}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Verb: autopilot (sync modules, then ingest — the hands-off loop for cron)
// ---------------------------------------------------------------------------

const AUTOPILOT_HELP = `brain autopilot [--mock]

The hands-off loop: run every ingestion module (sync), then let the LLM curate the
inbox (ingest). Wire this into cron. Needs ANTHROPIC_API_KEY for the ingest step
(unless --mock).`;

async function cmdAutopilot(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(AUTOPILOT_HELP);
    return 0;
  }
  out("=== autopilot: sync modules ===");
  const a = await cmdSync({ positionals: [], flags: {} });
  out("=== autopilot: ingest inbox ===");
  // Cost cap per run so a single autopilot pass can't fan out unbounded LLM calls.
  const ingestFlags: Record<string, string | boolean> = { limit: "30" };
  if (args.flags.mock) ingestFlags.mock = true;
  const b = await cmdIngest({ positionals: [], flags: ingestFlags });
  return a || b;
}

// ---------------------------------------------------------------------------
// Verb: ask (query the wiki; optionally file the answer back as a note)
// ---------------------------------------------------------------------------

const ASK_HELP = `brain ask "<question>" [--save] [--limit N]

Synthesize an answer from your vault, citing notes in [[id]] form. With --save, the
answer is filed back as a new idea note (Karpathy: "good answers become pages").
Needs ANTHROPIC_API_KEY. --limit caps how many notes feed the synthesis (default 10).`;

function rankByQuery(notes: IndexedNote[], q: string): IndexedNote[] {
  const terms = new Set(q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  return notes
    .map((n) => {
      const hay = `${n.title} ${n.summary} ${n.tags.join(" ")} ${n.body}`.toLowerCase();
      let s = 0;
      for (const t of terms) if (hay.includes(t)) s++;
      return { n, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.n);
}

async function cmdAsk(args: ParsedArgs): Promise<number> {
  if (args.flags.help) {
    out(ASK_HELP);
    return 0;
  }
  const q = args.positionals[0];
  if (!q || q.trim().length === 0) throw new UsageError('ask needs a question: brain ask "<question>"');
  if (!inferenceAvailable()) {
    err("ask needs ANTHROPIC_API_KEY (synthesis is an LLM call). Set it in .env.");
    return 1;
  }

  const limitRaw = flagStr(args, "limit");
  const limit = limitRaw ? Math.max(1, parseInt(limitRaw, 10) || 10) : 10;
  const ctx = rankByQuery(await loadVault(), q).slice(0, limit);
  if (ctx.length === 0) {
    out("no relevant notes found in the vault for that question.");
    return 0;
  }

  const sources = ctx
    .map((n) => `- [[${n.id}]] ${n.title}: ${n.summary}\n  ${n.body.replace(/\s+/g, " ").slice(0, 400)}`)
    .join("\n");
  const system =
    "Answer the question using ONLY the provided notes. Cite the notes you use inline as [[id]]. " +
    "If the notes don't cover it, say so plainly. Be concise and concrete.";
  const answer = await complete(`NOTES:\n${sources}\n\nQUESTION: ${q}`, { system, maxTokens: 700 });
  out(answer);

  if (args.flags.save === true) {
    const slug = slugify(q, 8) || "answer";
    const today = todayIso();
    const frontmatter: Frontmatter = {
      id: `idea-${slug}`,
      type: "idea",
      title: q,
      summary: answer.replace(/\s+/g, " ").slice(0, 160),
      created: today,
      updated: today,
      tags: ["synthesized"],
    };
    const order = ["id", "type", "title", "summary", "created", "updated", "tags"];
    const note: ParsedNote = { frontmatter, order, body: answer.trim(), hadFrontmatter: true };
    const dir = path.join(VAULT_ROOT, "resources/ideas");
    mkdirSync(dir, { recursive: true });
    const dest = uniquePath(path.join(dir, `${slug}.md`));
    await writeNote(dest, note);
    await appendLog("ask", `saved idea-${slug}`);
    out(`\nsaved -> ${vaultRelative(dest)}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

const TOP_HELP = `brain — personal-knowledge CLI over a markdown vault

Usage: bun tools/brain.ts <verb> [args]

Verbs:
  init    [path] [--force]
  capture "<text>" [--title T] [--source URL] [--type TYPE]
  promote <ref> --to <target> [--type TYPE]
  distill <ref> | --all [--force]
  query   "<terms>" [--limit N]
  lint    [--fix] [--strict]
  export
  sync    [module] [--dry-run]
  ingest  [--limit N] [--dry-run] [--mock]
  review  [--reason R]
  ask     "<question>" [--save]
  autopilot [--mock]

Run any verb with --help for details. Vault root: ${VAULT_ROOT}`;

type Handler = (args: ParsedArgs) => Promise<number>;

const HANDLERS: Record<string, { run: Handler; booleans: Set<string> }> = {
  capture: { run: cmdCapture, booleans: new Set(["help"]) },
  promote: { run: cmdPromote, booleans: new Set(["help"]) },
  distill: { run: cmdDistill, booleans: new Set(["help", "all", "force"]) },
  query: { run: cmdQuery, booleans: new Set(["help"]) },
  lint: { run: cmdLint, booleans: new Set(["help", "fix", "strict"]) },
  export: { run: cmdExport, booleans: new Set(["help"]) },
  sync: { run: cmdSync, booleans: new Set(["help", "dry-run"]) },
  init: { run: cmdInit, booleans: new Set(["help", "force"]) },
  ingest: { run: cmdIngest, booleans: new Set(["help", "dry-run", "mock"]) },
  review: { run: cmdReview, booleans: new Set(["help"]) },
  ask: { run: cmdAsk, booleans: new Set(["help", "save"]) },
  autopilot: { run: cmdAutopilot, booleans: new Set(["help", "mock"]) },
};

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const verb = argv[0];

  if (!verb || verb === "--help" || verb === "-h" || verb === "help") {
    out(TOP_HELP);
    return 0;
  }

  const handler = HANDLERS[verb];
  if (!handler) {
    err(`Unknown verb "${verb}".`);
    err(TOP_HELP);
    return 1;
  }

  const args = parseArgs(argv.slice(1), handler.booleans);
  return handler.run(args);
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    if (e instanceof UsageError) {
      err(`error: ${e.message}`);
    } else {
      err(`error: ${e instanceof Error ? e.message : String(e)}`);
    }
    process.exit(1);
  });
