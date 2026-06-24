/**
 * X-bookmarks module — pulls recent X (Twitter) bookmarks via the authed `xurl`
 * CLI and stores each bookmark verbatim in `inbox/x-bookmarks/`.
 *
 * Dedup is handled by the ingest core on (source="x-bookmarks", external_id=tweet_id),
 * so unlike the old Hermes script we need NO state.json. Summarization is left to
 * `brain distill` — the module stays deterministic and key-free (good for cron).
 *
 * Requires `xurl` on PATH and already authed (~/.xurl). Pull trigger; ingest core writes.
 */

import type { NormalizedRecord } from "../../ingest.ts";

export const manifest = {
  id: "x-bookmarks",
  description: "Recent X bookmarks via the authed xurl CLI, stored verbatim.",
  source: "xurl bookmarks",
  target: "inbox/x-bookmarks",
  enabled: true,
};

const PER_RUN = 50;

interface XUser {
  id: string;
  username?: string;
  name?: string;
}
interface XUrl {
  url?: string;
  expanded_url?: string;
}
interface XTweet {
  id: string;
  text?: string;
  created_at?: string;
  author_id?: string;
  note_tweet?: { text?: string };
  entities?: {
    urls?: XUrl[];
    hashtags?: { tag?: string }[];
  };
}

export async function read(): Promise<NormalizedRecord[]> {
  const proc = Bun.spawnSync(["xurl", "bookmarks", "-n", String(PER_RUN)]);
  if (proc.exitCode !== 0) {
    const e = new TextDecoder().decode(proc.stderr).slice(0, 300);
    throw new Error(`xurl bookmarks failed (exit ${proc.exitCode}): ${e}`);
  }

  const raw = new TextDecoder().decode(proc.stdout);
  let payload: { data?: XTweet[]; includes?: { users?: XUser[] } };
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(`xurl returned non-JSON: ${raw.slice(0, 200)}`);
  }

  const tweets = payload.data ?? [];
  const users = new Map<string, XUser>();
  for (const u of payload.includes?.users ?? []) users.set(u.id, u);

  const records: NormalizedRecord[] = [];
  for (const t of tweets) {
    // Prefer long-form note_tweet when present.
    let text = (t.note_tweet?.text || t.text || "").trim();

    // Expand t.co -> real URLs so the stored text is readable + searchable.
    const externalUrls: string[] = [];
    for (const u of t.entities?.urls ?? []) {
      const short = u.url ?? "";
      const expanded = u.expanded_url ?? short;
      if (short && text.includes(short)) text = text.replaceAll(short, expanded);
      if (expanded && !/(?:twitter|x)\.com/.test(expanded)) externalUrls.push(expanded);
    }

    const author = t.author_id ? users.get(t.author_id) : undefined;
    const handle = author?.username ?? "i"; // x.com/i/status/<id> redirects fine
    const name = author?.name ?? "";
    const date = (t.created_at ?? "").slice(0, 10) || undefined;
    const url = `https://x.com/${handle}/status/${t.id}`;
    const hashtags = (t.entities?.hashtags ?? [])
      .map((h) => h.tag)
      .filter((x): x is string => !!x);

    const sourceLine = `— [@${handle}${name ? ` (${name})` : ""}](https://x.com/${handle}) · [post](${url})`;
    const body = `${text}\n\n${sourceLine}`;

    records.push({
      source: "x-bookmarks",
      externalId: t.id, // tweet id = stable, perfect dedup key
      type: "source",
      title: `@${handle}: ${firstWords(text, 8)}`,
      body, // verbatim tweet + provenance line
      tags: ["x-bookmarks", "x.com", `@${handle}`, ...hashtags.map((h) => `#${h}`)],
      created: date,
      updated: date,
      sourceRef: url,
      target: "inbox/x-bookmarks",
    });
  }

  return records;
}

function firstWords(s: string, n: number): string {
  const w = s.replace(/\s+/g, " ").trim().split(" ").slice(0, n).join(" ");
  return w.length > 0 ? w : "bookmark";
}
