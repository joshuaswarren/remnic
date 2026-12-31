/**
 * Exa search backend (https://exa.ai/docs/reference/search).
 */
import { z } from "zod";

import type { WebSearchBackend, WebSearchOptions, WebSearchResult } from "./types.js";

const EXA_SEARCH_URL = "https://api.exa.ai/search";
const DEFAULT_LIMIT = 5;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SNIPPET_CHARS = 1500;

const optionalText = z.string().optional().catch(undefined);
const responseSchema = z.object({ results: z.array(z.unknown()) });
/** One raw Exa result. Anything that is not a linkable web page fails to parse. */
const resultSchema = z.object({
  url: z.string().regex(/^https?:/i),
  title: z.string().catch(""),
  highlights: z.array(z.string()).catch([]),
  text: z.string().catch(""),
  publishedDate: optionalText,
  author: optionalText,
});

/** The searchable results in one raw response; unusable entries are dropped. */
function toResults({ results }: z.infer<typeof responseSchema>): WebSearchResult[] {
  return results.flatMap((raw) => {
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success) return [];
    const { url, title, highlights, text, publishedDate, author } = parsed.data;
    const snippet = (highlights.join(" … ") || text).slice(0, MAX_SNIPPET_CHARS);
    const result: WebSearchResult = { url, title, snippet };
    if (publishedDate !== undefined) result.publishedDate = publishedDate;
    if (author !== undefined) result.author = author;
    return [result];
  });
}

function requestBody(query: string, { limit, includeDomains, excludeDomains }: WebSearchOptions): string {
  return JSON.stringify({
    query,
    type: "auto",
    numResults: limit ?? DEFAULT_LIMIT,
    // JSON.stringify drops the undefined ones.
    includeDomains: includeDomains?.length ? includeDomains : undefined,
    excludeDomains: excludeDomains?.length ? excludeDomains : undefined,
    contents: { highlights: true },
  });
}

/**
 * Error messages are built here and never copy the cause's message: fetch
 * errors can quote the request headers, key included.
 */
function exaError(
  cause: unknown,
  fallback: string,
  { timeout, timeoutMs, caller }: { timeout: AbortSignal; timeoutMs: number; caller: AbortSignal | undefined },
): Error {
  if (timeout.aborted) return new Error(`Exa search timed out after ${timeoutMs}ms`);
  if (caller?.aborted) return new Error("Exa search aborted");
  return new Error(`Exa search ${fallback} (${cause instanceof Error ? cause.name : "unknown error"})`);
}

async function searchExa(apiKey: string, query: string, options: WebSearchOptions): Promise<WebSearchResult[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(EXA_SEARCH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: requestBody(query, options),
      // A redirect would carry x-api-key to another host.
      redirect: "error",
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    });
  } catch (err) {
    throw exaError(err, "request failed", { timeout, timeoutMs, caller: options.signal });
  }
  if (!response.ok) throw new Error(`Exa search failed: HTTP ${response.status}`);

  try {
    return toResults(responseSchema.parse(await response.json()));
  } catch (err) {
    throw exaError(err, "returned an unreadable response", { timeout, timeoutMs, caller: options.signal });
  }
}

export function createExaBackend(apiKey: string): WebSearchBackend {
  return { id: "exa", search: (query, options = {}) => searchExa(apiKey, query, options) };
}
