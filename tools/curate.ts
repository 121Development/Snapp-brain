/**
 * Curation — the LLM "wiki maintainer" pass (Karpathy's ingest operation).
 *
 * For a new inbox item, the model (project-local inference) reads the item plus
 * relevant existing notes plus the schema, and returns a structured CurationPlan:
 * where it goes (PARA), its summary/type/tags, cross-links, related-note updates
 * (the multi-page ripple), and flags for anything uncertain. brain.ts applies the
 * plan deterministically — so the LLM decides, but file changes are auditable code.
 *
 * Split on purpose: curate() (LLM, needs a key) vs. applyCuration() (deterministic,
 * in brain.ts, fully testable). mockPlan() exercises the apply path with no key.
 */

import { complete } from "./inference.ts";
import { asString, type IndexedNote } from "./lib.ts";

/** Valid PARA destinations a plan may target. */
export const PARA_DESTS = [
  "projects",
  "areas",
  "resources/people",
  "resources/ideas",
  "resources/sources",
  "resources/notes",
  "archive",
] as const;

export interface CurationFlag {
  reason: string; // e.g. "low-confidence" | "ambiguous" | "duplicate" | "contradiction" | "actionable"
  detail?: string;
}

export interface RelatedUpdate {
  id: string; // existing note id to touch
  addition: string; // a one-line markdown addition (usually a back-link + context)
}

export interface CurationPlan {
  summary: string;
  type: string;
  destination: string; // one of PARA_DESTS
  tags: string[];
  links: string[]; // wikilink targets (existing note ids/titles) to weave in
  related: RelatedUpdate[];
  flags: CurationFlag[];
  confidence: number; // 0..1
}

const CURATOR_SYSTEM = `You are the disciplined maintainer of a personal knowledge wiki (Markdown + PARA + [[wikilinks]]).
A new item has arrived in the inbox. Do the bookkeeping a human would abandon:
- File it into its single best home (PARA destination).
- Write ONE crisp summary line (max 25 words).
- Assign a type from the schema and useful tags.
- Cross-link it to the most relevant EXISTING notes by their id.
- List related existing notes that should be updated (e.g. a person/company the item mentions) with a one-line addition each.
- FLAG uncertainty instead of guessing silently.

Flag reasons to use when warranted: "low-confidence" (unsure of placement), "ambiguous" (two homes fit), "duplicate" (very close to an existing note), "contradiction" (conflicts with an existing note), "actionable" (implies a task/todo).

Return STRICT JSON only (no prose, no code fence) with exactly:
{"summary": string, "type": string, "destination": string, "tags": string[], "links": string[], "related": [{"id": string, "addition": string}], "flags": [{"reason": string, "detail": string}], "confidence": number}
confidence is 0..1. Only reference ids that appear in the provided existing notes.`;

/** Pick the most relevant existing (non-inbox) notes to give the curator as context. */
export function pickContext(note: IndexedNote, all: IndexedNote[], k = 8): IndexedNote[] {
  const terms = tokenize(`${note.title} ${note.summary} ${note.body}`);
  return all
    .filter((n) => n.path !== note.path && !n.path.split("/").includes("inbox"))
    .map((n) => ({ n, s: overlap(terms, tokenize(`${n.title} ${n.summary} ${n.tags.join(" ")} ${n.body}`)) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.n);
}

/** LLM curation. Needs an API key (throws via complete() otherwise). */
export async function curate(
  note: IndexedNote,
  context: IndexedNote[],
  schema: string,
): Promise<CurationPlan> {
  const ctx =
    context.map((n) => `- [[${n.id}]] (${n.type}) ${n.title}: ${n.summary}`).join("\n") || "(none yet)";
  const body = note.body.length > 4000 ? note.body.slice(0, 4000) : note.body;
  const prompt =
    `SCHEMA / CONVENTIONS:\n${schema.slice(0, 2500)}\n\n` +
    `VALID DESTINATIONS: ${PARA_DESTS.join(", ")}\n\n` +
    `EXISTING RELATED NOTES:\n${ctx}\n\n` +
    `NEW ITEM (id ${note.id}, current tags: ${note.tags.join(", ") || "none"}):\n` +
    `title: ${note.title}\n---\n${body}\n---`;
  const raw = await complete(prompt, { system: CURATOR_SYSTEM, maxTokens: 1000 });
  return normalizePlan(parseJson(raw), note);
}

/** Deterministic, no-LLM plan — for offline testing and as a heuristic fallback. */
export function mockPlan(note: IndexedNote): CurationPlan {
  const tags = note.tags;
  const isBookmark = tags.includes("x-bookmarks") || tags.includes("x.com");
  const destination = isBookmark ? "resources/sources" : "resources/notes";
  const type = isBookmark ? "source" : "note";
  const firstLine = note.body.replace(/\s+/g, " ").trim().split(". ")[0];
  const summary = firstLine.length > 0 ? firstLine.slice(0, 140) : note.title;
  const flags: CurationFlag[] =
    note.body.trim().length < 40 ? [{ reason: "low-signal", detail: "very short item" }] : [];
  return {
    summary,
    type,
    destination,
    tags: [...new Set([...tags, "auto"])],
    links: [],
    related: [],
    flags,
    confidence: 0.8,
  };
}

// ---------------------------------------------------------------------------

function normalizePlan(p: Partial<CurationPlan>, note: IndexedNote): CurationPlan {
  const destination = PARA_DESTS.includes((p.destination ?? "") as (typeof PARA_DESTS)[number])
    ? (p.destination as string)
    : "resources/notes";
  return {
    summary: (asString(p.summary as string) || note.title).replace(/\s+/g, " ").trim().slice(0, 200),
    type: (p.type as string) || "note",
    destination,
    tags: arr(p.tags),
    links: arr(p.links),
    related: Array.isArray(p.related)
      ? p.related
          .filter((r): r is RelatedUpdate => !!r && typeof r.id === "string" && typeof r.addition === "string")
          .slice(0, 20)
      : [],
    flags: Array.isArray(p.flags)
      ? p.flags.filter((f): f is CurationFlag => !!f && typeof f.reason === "string").slice(0, 10)
      : [],
    confidence: clamp01(typeof p.confidence === "number" ? p.confidence : 0.5),
  };
}

/** Extract a JSON object from a model response that may include fences/prose. */
function parseJson(raw: string): Partial<CurationPlan> {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) s = s.slice(start, end + 1);
  try {
    return JSON.parse(s) as Partial<CurationPlan>;
  } catch {
    throw new Error(`curator returned unparseable JSON: ${raw.slice(0, 160)}`);
  }
}

function tokenize(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2),
  );
}

function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
}

function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}
