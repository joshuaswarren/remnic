/**
 * Exa search backend (https://exa.ai/docs/reference/search).
 */
import { z } from "zod";

import type { WebSearchBackend, WebSearchResult } from "./types.js";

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

export function createExaBackend(apiKey: string): WebSearchBackend {
  return {
    id: "exa",
    async search(query, options = {}) {
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timeout = AbortSignal.timeout(timeoutMs);
      // Error messages are built here and never copy the cause: fetch errors
      // and Exa error bodies can quote the request headers, key included.
      const failure = (cause: unknown, fallback: string): Error => {
        if (timeout.aborted) return new Error(`Exa search timed out after ${timeoutMs}ms`);
        if (options.signal?.aborted) return new Error("Exa search aborted");
        return new Error(`Exa search ${fallback} (${cause instanceof Error ? cause.name : "unknown error"})`);
      };

      let response: Response;
      try {
        response = await fetch(EXA_SEARCH_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": apiKey },
          body: JSON.stringify({
            query,
            type: "auto",
            numResults: options.limit ?? DEFAULT_LIMIT,
            // JSON.stringify drops the undefined ones.
            includeDomains: options.includeDomains?.length ? options.includeDomains : undefined,
            excludeDomains: options.excludeDomains?.length ? options.excludeDomains : undefined,
            contents: { highlights: true },
          }),
          // A redirect would carry x-api-key to another host.
          redirect: "error",
          signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
        });
      } catch (err) {
        throw failure(err, "request failed");
      }
      if (!response.ok) throw new Error(`Exa search failed: HTTP ${response.status}`);

      let body: z.infer<typeof responseSchema>;
      try {
        body = responseSchema.parse(await response.json());
      } catch (err) {
        throw failure(err, "returned an unreadable response");
      }
      return body.results.flatMap((raw) => {
        const parsed = resultSchema.safeParse(raw);
        if (!parsed.success) return [];
        const { url, title, highlights, text, publishedDate, author } = parsed.data;
        const snippet = (highlights.join(" … ") || text).slice(0, MAX_SNIPPET_CHARS);
        const result: WebSearchResult = { url, title, snippet };
        if (publishedDate !== undefined) result.publishedDate = publishedDate;
        if (author !== undefined) result.author = author;
        return [result];
      });
    },
  };
}
