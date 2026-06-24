/**
 * Project-local inference — a tiny, dependency-free Anthropic client.
 *
 * Deliberately self-contained: the brain ships STANDALONE, so it must never
 * reach into PAI or any host tooling for LLM calls. The key comes from the
 * environment (`ANTHROPIC_API_KEY`) or a `.env` file at the repo root. No SDK —
 * just fetch. If no key is configured, callers fall back to offline behavior.
 */

/** Cheap, fast default. Override per-call via opts.model. */
const DEFAULT_MODEL = "claude-haiku-4-5-20251001";

let cachedKey: string | null | undefined;

/** ANTHROPIC_API_KEY from env, else parsed from <repo>/.env. Cached per process. */
export function getApiKey(): string | null {
  if (cachedKey !== undefined) return cachedKey;
  // lib.ts loads <repo>/.env into process.env at import, so env is enough here.
  const key = (process.env.ANTHROPIC_API_KEY ?? "").trim();
  cachedKey = key.length > 0 ? key : null;
  return cachedKey;
}

/** True when an API key is configured (so callers can branch to offline mode). */
export function inferenceAvailable(): boolean {
  return getApiKey() !== null;
}

export interface CompleteOpts {
  system?: string;
  model?: string;
  maxTokens?: number;
}

interface AnthropicResponse {
  content?: { type?: string; text?: string }[];
}

/** Single-shot completion against the Anthropic Messages API. Throws on no-key or HTTP error. */
export async function complete(prompt: string, opts: CompleteOpts = {}): Promise<string> {
  const key = getApiKey();
  if (!key) throw new Error("no ANTHROPIC_API_KEY (set it in the environment or <repo>/.env)");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: opts.model ?? ((process.env.BRAIN_MODEL ?? "").trim() || DEFAULT_MODEL),
      max_tokens: opts.maxTokens ?? 256,
      ...(opts.system ? { system: opts.system } : {}),
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Anthropic API ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as AnthropicResponse;
  return (data.content ?? [])
    .map((b) => b.text ?? "")
    .join("")
    .trim();
}

/** A single-line executive summary for a note's `summary:` field. */
export async function summarize(body: string): Promise<string> {
  const system =
    "Write ONE concrete sentence (max 25 words) summarizing the note below. " +
    "No preamble, no bullets, no surrounding quotes — just the sentence.";
  const text = body.length > 6000 ? body.slice(0, 6000) : body;
  const out = await complete(text, { system, maxTokens: 120 });
  return out.replace(/\s+/g, " ").trim();
}
