/**
 * brain-cli shared library.
 *
 * Zero external dependencies — Bun + Node built-ins only.
 *
 * Responsibilities:
 *   - Hand-rolled frontmatter parse/serialize for the vault's intentionally
 *     simple YAML shape (flat scalars + simple inline arrays). Unknown keys
 *     are preserved on round-trip.
 *   - Recursive `.md` walk with fixed exclusions (.git, .derived, node_modules).
 *   - Deterministic slugify.
 *   - Append-only log writer for `log.md`.
 *   - Wikilink extraction + resolution against an in-memory note index.
 *
 * Vault root is resolved as the parent of this `tools/` directory.
 */

import * as path from "node:path";
import { homedir } from "node:os";
import { readdirSync, readFileSync, statSync } from "node:fs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Closed `type` vocabulary.
 * KEEP IN SYNC WITH _schema/types.md.
 */
export const NOTE_TYPES = [
  "person",
  "company",
  "project",
  "area",
  "idea",
  "source",
  "event",
  "note",
  "packet",
] as const;

export type NoteType = (typeof NOTE_TYPES)[number];

/** Default type applied when none is supplied or recognized. */
export const DEFAULT_TYPE: NoteType = "note";

/**
 * Directory names excluded from every vault walk.
 *
 * `tools/` is excluded because it holds the CLI source and docs (this very
 * file, README.md), not vault knowledge — its example frontmatter and
 * `[[wikilinks]]` must never be scanned as notes.
 */
export const EXCLUDED_DIRS = new Set([".git", ".derived", "node_modules", "tools"]);

/** Repo-meta markdown files that are NOT vault notes, so lint/query ignore them. */
export const EXCLUDED_FILES = new Set(["README.md", "CONTRIBUTING.md", "CHANGELOG.md"]);

/** Where the CLI code lives (parent of this `tools/` directory) — the repo root. */
export const REPO_ROOT: string = path.resolve(import.meta.dir, "..");

// Load <repo>/.env into process.env (never overriding real env vars) so an
// install can configure BRAIN_VAULT and ANTHROPIC_API_KEY without exporting them.
loadDotEnv(path.join(REPO_ROOT, ".env"));

/**
 * Vault root — the DATA location, deliberately separate from the code so this
 * repo can be shared/open-sourced while the markdown (and any sensitive info)
 * lives elsewhere. Configure via BRAIN_VAULT (env or <repo>/.env); default ~/brain.
 */
export const VAULT_ROOT: string = path.resolve(
  expandHome((process.env.BRAIN_VAULT ?? "").trim() || path.join(homedir(), "snapp-brain")),
);

function loadDotEnv(file: string): void {
  let txt: string;
  try {
    txt = readFileSync(file, "utf8");
  } catch {
    return; // no .env — fine
  }
  for (const line of txt.split("\n")) {
    const s = line.trim();
    if (!s || s.startsWith("#") || !s.includes("=")) continue;
    const eq = s.indexOf("=");
    const k = s.slice(0, eq).trim();
    if (k && process.env[k] === undefined) {
      process.env[k] = s.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return path.join(homedir(), p.slice(2));
  return p;
}

/** Canonical log file path. */
export const LOG_PATH: string = path.join(VAULT_ROOT, "log.md");

/** Disposable / regenerable output directory. */
export const DERIVED_DIR: string = path.join(VAULT_ROOT, ".derived");

// ---------------------------------------------------------------------------
// Frontmatter types
// ---------------------------------------------------------------------------

/**
 * A parsed frontmatter value. The vault only ever uses strings and string
 * arrays, but numbers/booleans are accepted so unknown keys survive
 * round-tripping without being mangled into strings.
 */
export type FrontmatterValue = string | number | boolean | string[];

export interface Frontmatter {
  [key: string]: FrontmatterValue;
}

export interface ParsedNote {
  /** Parsed frontmatter map. Empty object when the file has no frontmatter. */
  frontmatter: Frontmatter;
  /** Insertion order of frontmatter keys, for stable re-serialization. */
  order: string[];
  /** Everything after the closing `---`, verbatim (no leading newline). */
  body: string;
  /** Whether a frontmatter block was present at all. */
  hadFrontmatter: boolean;
}

// ---------------------------------------------------------------------------
// Frontmatter parsing
// ---------------------------------------------------------------------------

/**
 * Keys that are always treated as arrays (so `tags:` with no value becomes
 * `[]`, not the empty string). Other keys remain scalar unless written as an
 * inline `[...]` array.
 */
const ARRAY_KEYS = new Set(["aliases", "tags"]);

/**
 * Parse a markdown document into frontmatter + body.
 *
 * Recognizes a leading frontmatter block delimited by a `---` line at the very
 * start of the file and a following `---` line. Only the intentionally-simple
 * shapes are supported:
 *   - `key: scalar`
 *   - `key: [a, b, c]`  (inline arrays)
 *   - `key:`            (empty -> "" for scalars, [] for known array keys)
 *
 * Unknown keys are preserved (kept in `order` and `frontmatter`). Quotes around
 * scalar values are stripped. If no frontmatter block is present, the whole
 * input is treated as the body.
 */
export function parseFrontmatter(raw: string): ParsedNote {
  // Normalize CRLF so delimiter detection is consistent. Body is preserved in
  // normalized form; the serializer re-emits with `\n`.
  const text = raw.replace(/\r\n/g, "\n");

  if (!text.startsWith("---\n") && text !== "---" && !text.startsWith("---\n---")) {
    // No opening delimiter at column 0 -> no frontmatter.
    if (!startsWithDelimiter(text)) {
      return { frontmatter: {}, order: [], body: stripLeadingNewline(text), hadFrontmatter: false };
    }
  }

  if (!startsWithDelimiter(text)) {
    return { frontmatter: {}, order: [], body: stripLeadingNewline(text), hadFrontmatter: false };
  }

  const lines = text.split("\n");
  // lines[0] is the opening "---". Find the closing "---".
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      closeIdx = i;
      break;
    }
  }

  if (closeIdx === -1) {
    // Opening delimiter but never closed: treat entire input as body to avoid
    // silently eating content. This is the safe, loud-by-absence choice.
    return { frontmatter: {}, order: [], body: stripLeadingNewline(text), hadFrontmatter: false };
  }

  const frontmatter: Frontmatter = {};
  const order: string[] = [];

  for (let i = 1; i < closeIdx; i++) {
    const line = lines[i];
    if (line.trim() === "") continue; // skip blank lines inside frontmatter
    if (line.trimStart().startsWith("#")) continue; // skip comment lines

    const colon = line.indexOf(":");
    if (colon === -1) continue; // not a key: value line; ignore defensively

    const key = line.slice(0, colon).trim();
    if (key === "") continue;

    const rawValue = line.slice(colon + 1).trim();
    const value = parseScalarOrArray(key, rawValue);

    if (!(key in frontmatter)) order.push(key);
    frontmatter[key] = value;
  }

  // Body = everything after the closing delimiter line. We rejoin with "\n"
  // and strip exactly one leading newline so the body starts at real content.
  const body = lines.slice(closeIdx + 1).join("\n");
  return { frontmatter, order, body: stripLeadingNewline(body), hadFrontmatter: true };
}

function startsWithDelimiter(text: string): boolean {
  return text === "---" || text.startsWith("---\n");
}

function stripLeadingNewline(s: string): string {
  return s.startsWith("\n") ? s.slice(1) : s;
}

/** Parse a single frontmatter value into scalar or string array. */
function parseScalarOrArray(key: string, rawValue: string): FrontmatterValue {
  if (rawValue === "") {
    return ARRAY_KEYS.has(key) ? [] : "";
  }

  // Inline array: [a, b, c]
  if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
    const inner = rawValue.slice(1, -1).trim();
    if (inner === "") return [];
    return splitInlineArray(inner).map((item) => unquote(item.trim())).filter((item) => item.length > 0);
  }

  // Scalar. Strip surrounding quotes. We intentionally keep everything as a
  // string for the vault's known keys; numbers/booleans only matter for
  // preserving unknown keys, and string round-tripping is lossless for those.
  return unquote(rawValue);
}

/**
 * Split an inline-array body on commas, honoring quoted segments so a value
 * like `"a, b"` stays intact.
 */
function splitInlineArray(inner: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

/** Remove a single layer of matching surrounding quotes. */
function unquote(s: string): string {
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

// ---------------------------------------------------------------------------
// Frontmatter serialization
// ---------------------------------------------------------------------------

/**
 * Serialize frontmatter + body back into a full markdown document.
 *
 * Key ordering: keys present in `order` are emitted first (preserving original
 * round-trip order), then any new keys not in `order` in insertion order.
 * Arrays are emitted as inline `[a, b]`. Scalars containing characters that
 * would break the simple parser (`:` `#` leading/trailing space, or a value
 * that looks like an array) are quoted.
 */
export function serializeNote(note: ParsedNote): string {
  const { frontmatter, order, body } = note;
  const keys = orderedKeys(frontmatter, order);

  const fmLines: string[] = ["---"];
  for (const key of keys) {
    const value = frontmatter[key];
    fmLines.push(`${key}: ${serializeValue(value)}`);
  }
  fmLines.push("---");

  const fm = fmLines.join("\n");
  // Exactly one blank line between frontmatter and body for readability, and a
  // trailing newline so the file is POSIX-clean.
  const trimmedBody = body.replace(/\s+$/, "");
  return trimmedBody.length > 0 ? `${fm}\n\n${trimmedBody}\n` : `${fm}\n`;
}

function orderedKeys(frontmatter: Frontmatter, order: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const key of order) {
    if (key in frontmatter && !seen.has(key)) {
      result.push(key);
      seen.add(key);
    }
  }
  for (const key of Object.keys(frontmatter)) {
    if (!seen.has(key)) {
      result.push(key);
      seen.add(key);
    }
  }
  return result;
}

function serializeValue(value: FrontmatterValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => quoteIfNeeded(String(v))).join(", ")}]`;
  }
  if (typeof value === "string") {
    return quoteIfNeeded(value);
  }
  // number | boolean — emit literally.
  return String(value);
}

/** Quote a scalar only when it would otherwise confuse the parser. */
function quoteIfNeeded(s: string): string {
  if (s === "") return "";
  const needsQuote =
    s.includes(":") ||
    s.includes("#") ||
    s.includes("\n") ||
    s !== s.trim() ||
    (s.startsWith("[") && s.endsWith("]"));
  if (!needsQuote) return s;
  // Prefer double quotes; escape any embedded double quotes.
  return `"${s.replace(/"/g, '\\"')}"`;
}

// ---------------------------------------------------------------------------
// File walk
// ---------------------------------------------------------------------------

/**
 * Recursively collect absolute paths to every `.md` file under `root`,
 * excluding EXCLUDED_DIRS at any depth. Uses Node's synchronous fs for
 * portability and deterministic ordering (sorted).
 */
export function walkMarkdown(root: string = VAULT_ROOT): string[] {
  const results: string[] = [];

  function recurse(dir: string): void {
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // Unreadable directory: skip rather than crash the whole walk.
      return;
    }

    // Sort for deterministic output across platforms.
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        recurse(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".md") && !EXCLUDED_FILES.has(entry.name)) {
        results.push(path.join(dir, entry.name));
      }
    }
  }

  // Guard: only walk if root exists and is a directory.
  try {
    if (!statSync(root).isDirectory()) return results;
  } catch {
    return results;
  }

  recurse(root);
  return results;
}

// ---------------------------------------------------------------------------
// Slugify
// ---------------------------------------------------------------------------

/**
 * Deterministic kebab-case slug:
 *   - lowercased
 *   - diacritics stripped via NFKD normalization
 *   - any run of non-alphanumeric chars collapsed to a single hyphen
 *   - leading/trailing hyphens trimmed
 *   - capped at `maxWords` words when derived from free text
 *
 * Returns "" for input that contains no alphanumeric content; callers decide
 * the fallback (e.g. a timestamp).
 */
export function slugify(input: string, maxWords = Infinity): string {
  const normalized = input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining diacritics
    .toLowerCase();

  let words = normalized
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);

  if (Number.isFinite(maxWords)) {
    words = words.slice(0, maxWords);
  }

  return words.join("-");
}

/** Filename (without `.md`) reduced to its comparable slug. */
export function fileSlug(filePath: string): string {
  const base = path.basename(filePath, ".md");
  return slugify(base);
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

/**
 * Append a timestamped line to the vault `log.md`, creating the file with a
 * heading if it does not yet exist. Returns the line written.
 *
 * Format: `- YYYY-MM-DDTHH:MM:SS±ZZ verb: detail`
 */
export async function appendLog(verb: string, detail: string): Promise<string> {
  const stamp = new Date().toISOString();
  const line = `- ${stamp} **${verb}**: ${detail}`;

  const file = Bun.file(LOG_PATH);
  const exists = await file.exists();
  if (!exists) {
    await Bun.write(LOG_PATH, `# Brain Log\n\n${line}\n`);
    return line;
  }

  const current = await file.text();
  const needsNewline = current.length > 0 && !current.endsWith("\n");
  await Bun.write(LOG_PATH, `${current}${needsNewline ? "\n" : ""}${line}\n`);
  return line;
}

// ---------------------------------------------------------------------------
// Wikilinks
// ---------------------------------------------------------------------------

export interface Wikilink {
  /** The target token, e.g. `Some Note` in `[[Some Note|alias]]`. */
  target: string;
  /** The display alias if present, else the target. */
  alias: string;
  /** Raw matched text including brackets, for replacement. */
  raw: string;
}

/**
 * Replace fenced and inline code spans with same-length blanks so that example
 * `[[wikilinks]]` written inside backticks (e.g. in schema docs) are NOT counted
 * as real links. Length/newlines are preserved so any position-based logic stays
 * valid.
 */
function maskCode(body: string): string {
  let masked = body.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (m) =>
    m.replace(/[^\n]/g, " "),
  );
  masked = masked.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  return masked;
}

/**
 * Extract every `[[wikilink]]` (with optional `|alias`) from a body string.
 * Wikilinks inside code spans/blocks are ignored. Returns matches in source
 * order, including duplicates.
 */
export function extractWikilinks(body: string): Wikilink[] {
  const links: Wikilink[] = [];
  const re = /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g;
  const scanned = maskCode(body);
  let match: RegExpExecArray | null;
  while ((match = re.exec(scanned)) !== null) {
    const target = match[1].trim();
    const alias = (match[2] ?? match[1]).trim();
    if (target.length === 0) continue;
    links.push({ target, alias, raw: match[0] });
  }
  return links;
}

/**
 * A note loaded into the resolver index.
 */
export interface IndexedNote {
  path: string;
  id: string;
  type: string;
  title: string;
  summary: string;
  tags: string[];
  body: string;
  frontmatter: Frontmatter;
}

/**
 * Build a wikilink resolution lookup over a set of indexed notes.
 *
 * A `[[X]]` target resolves to a note whose filename-slug, `id`, or `title`
 * matches X case-insensitively. The returned function yields the matching
 * IndexedNote or `null` when unresolved.
 */
export function buildLinkResolver(notes: IndexedNote[]): (target: string) => IndexedNote | null {
  const byKey = new Map<string, IndexedNote>();

  const add = (key: string, note: IndexedNote): void => {
    const norm = key.trim().toLowerCase();
    if (norm.length === 0) return;
    // First writer wins to keep resolution deterministic and stable.
    if (!byKey.has(norm)) byKey.set(norm, note);
  };

  for (const note of notes) {
    add(note.id, note);
    add(note.title, note);
    add(fileSlug(note.path), note);
    // Also index the slugified id/title so `[[Some Note]]` resolves to a file
    // named `some-note.md` even when title casing differs from the filename.
    add(slugify(note.title), note);
  }

  return (target: string): IndexedNote | null => {
    const norm = target.trim().toLowerCase();
    if (byKey.has(norm)) return byKey.get(norm) ?? null;
    // Fallback: try the slugified form of the target.
    const slug = slugify(target);
    return byKey.get(slug) ?? null;
  };
}

/**
 * Load every markdown note in the vault into IndexedNote records.
 * Notes whose frontmatter fails to parse still load with empty/derived fields
 * so downstream commands (lint) can report them.
 */
export async function loadVault(root: string = VAULT_ROOT): Promise<IndexedNote[]> {
  const paths = walkMarkdown(root);
  const notes: IndexedNote[] = [];

  for (const p of paths) {
    // Skip the vault log itself — it is an append-only journal, not a note.
    if (path.resolve(p) === path.resolve(LOG_PATH)) continue;

    const text = await Bun.file(p).text();
    const parsed = parseFrontmatter(text);
    const fm = parsed.frontmatter;

    notes.push({
      path: p,
      id: asString(fm.id),
      type: asString(fm.type),
      title: asString(fm.title),
      summary: asString(fm.summary),
      tags: asArray(fm.tags),
      body: parsed.body,
      frontmatter: fm,
    });
  }

  return notes;
}

/** Coerce a frontmatter value to a single string (first element for arrays). */
export function asString(value: FrontmatterValue | undefined): string {
  if (value === undefined) return "";
  if (Array.isArray(value)) return value.length > 0 ? String(value[0]) : "";
  return String(value);
}

/** Coerce a frontmatter value to a string array. */
export function asArray(value: FrontmatterValue | undefined): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.map(String);
  if (value === "") return [];
  return [String(value)];
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------

/** Today's date as ISO `YYYY-MM-DD` in local time. */
export function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Path relative to the vault root, with forward slashes. */
export function vaultRelative(absPath: string): string {
  return path.relative(VAULT_ROOT, absPath).split(path.sep).join("/");
}

/** Type guard: is `t` a member of the closed vocabulary? */
export function isValidType(t: string): t is NoteType {
  return (NOTE_TYPES as readonly string[]).includes(t);
}
