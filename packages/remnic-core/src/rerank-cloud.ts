/**
 * Cloud rerank provider (issue #3867): `rerankProvider: "cloud"` sends the
 * whole candidate batch in ONE `POST {rerankCloudUrl}` request using the
 * Jina/Cohere-compatible `/v1/rerank` shape —
 * `{model?, query, documents, top_n}` in,
 * `{results: [{index, relevance_score}]}` out — then maps result indices
 * back onto candidate ids best-first. Native TEI serves a different dialect
 * (`{query, texts}` → `[{index, score}]`), so a native TEI deployment needs
 * a compatibility adapter that speaks this shape.
 *
 * Same contract as `rerankLocalOrNoop`: returns ranked candidate ids or
 * null to fail open (caller keeps pre-rerank order). Server-side batching is
 * the cross-encoder property; the client never fans out per candidate.
 */
import { isIPv4 } from "node:net";
import { log } from "./logger.js";
import { readEnvVar } from "./runtime/env.js";
import {
  RERANK_LLM_SNIPPET_CHARS,
  type RerankCache,
  clampSnippet,
  stableKey,
} from "./rerank.js";

/** Same hard deadline the local path applies inside rerankLocalOrNoop. */
const CLOUD_RERANK_TIMEOUT_CAP_MS = 2500;

export interface RerankCloudOptions {
  query: string;
  candidates: Array<{ id: string; snippet: string }>;
  enabled: boolean;
  /** `rerankCloudUrl` — unset means the provider is a debug-logged no-op. */
  url?: string;
  /** `rerankCloudModel` — sent as `model` when set. */
  model?: string;
  /** `rerankCloudApiKeyEnv` — env var NAME holding the bearer token. */
  apiKeyEnv?: string;
  timeoutMs: number;
  maxCandidates: number;
  cache?: RerankCache;
  cacheEnabled: boolean;
  cacheTtlMs: number;
  /** Caller deadline/request signal, composed with the cloud timeout so a
   *  spent assembly budget or disconnect stops the in-flight request. */
  signal?: AbortSignal;
  /** Test seam; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Wire shape of a `/v1/rerank` response. The fetch body arrives as `any`;
 * fields are validated with Number guards before use — a string or NaN
 * `index`/`relevance_score` entry is skipped rather than trusted.
 */
interface RerankWireResult {
  index: number;
  relevance_score?: number;
  relevanceScore?: number;
}

interface RerankWireResponse {
  results?: Array<RerankWireResult | null> | null;
}

/**
 * Transport rule: query text and candidate snippets leave the process only
 * over HTTPS. `http:` is allowed for LOOPBACK endpoints only (a same-host
 * TEI/vLLM sidecar is the documented deployment) — hostname `localhost`,
 * any `*.localhost` name, an IPv4 `127.0.0.0/8` literal, or `::1`. Every
 * other scheme and every remote `http:` URL is refused.
 */
function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "::1" || hostname === "[::1]") return true;
  return isIPv4(hostname) && hostname.startsWith("127.");
}

function isConfidentialRerankUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") return isLoopbackHost(parsed.hostname);
  return false;
}

/** Named owner contract for the `/v1/rerank` request body. */
interface RerankWireRequest {
  model?: string;
  query: string;
  documents: string[];
  top_n: number;
}

/**
 * Map `{results: [{index, relevance_score}]}` onto candidate ids.
 * - Scored entries sort by relevance desc, ties by document index asc.
 * - Candidates the response omits keep their original relative order at the
 *   tail — the same contract reorderByRankedKeys applies downstream.
 * - Returns null on an unusable payload (fail-open, never throws).
 */
function mapWireResults(parsed: RerankWireResponse | null, ids: readonly string[]): string[] | null {
  // res.json() resolves to whatever the body was — a 200 carrying `null`
  // must fail open here, not throw on `.results` access. Non-object
  // primitives yield `results === undefined` and fail the array check below.
  if (parsed === null) return null;
  const results = parsed.results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const scored: Array<{ index: number; score: number }> = [];
  const seen = new Set<number>();
  for (const item of results) {
    if (item === null) continue;
    const index = item.index;
    const score = item.relevance_score ?? item.relevanceScore;
    if (!Number.isInteger(index) || index < 0 || index >= ids.length) continue;
    if (score === undefined || !Number.isFinite(score)) continue;
    if (seen.has(index)) continue;
    seen.add(index);
    scored.push({ index, score });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const rankedIds = scored.map((s) => ids[s.index]);
  for (let i = 0; i < ids.length; i++) {
    if (!seen.has(i)) rankedIds.push(ids[i]);
  }
  return rankedIds;
}

export async function rerankCloudOrNoop(opts: RerankCloudOptions): Promise<string[] | null> {
  if (!opts.enabled) return null;
  const url = opts.url;
  if (url === undefined || url.length === 0) {
    log.debug("rerankProvider=cloud but rerankCloudUrl is unset; skipping rerank");
    return null;
  }
  if (!isConfidentialRerankUrl(url)) {
    log.debug(
      "rerankProvider=cloud endpoint is not https (loopback http excepted); skipping rerank",
    );
    return null;
  }
  const take = Math.min(opts.maxCandidates, opts.candidates.length);
  const picked = opts.candidates.slice(0, take);
  const ids = picked.map((c) => c.id);
  if (ids.length <= 1) return ids;

  const key = stableKey(opts.query, ids);
  if (opts.cache && opts.cacheEnabled) {
    const cached = opts.cache.get(key);
    if (cached) return cached;
  }

  const body: RerankWireRequest = {
    query: opts.query,
    documents: picked.map((c) => clampSnippet(c.snippet, RERANK_LLM_SNIPPET_CHARS)),
    top_n: ids.length,
  };
  if (opts.model !== undefined && opts.model.length > 0) {
    body.model = opts.model;
  }

  const apiKey =
    opts.apiKeyEnv !== undefined && opts.apiKeyEnv.length > 0
      ? readEnvVar(opts.apiKeyEnv)
      : undefined;
  const headers: Record<string, string> =
    apiKey !== undefined && apiKey.length > 0
      ? { "content-type": "application/json", authorization: `Bearer ${apiKey}` }
      : { "content-type": "application/json" };

  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = Math.min(opts.timeoutMs, CLOUD_RERANK_TIMEOUT_CAP_MS);
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      // Never let a redirect carry the POST body (query + snippets) to a
      // host the scheme gate did not validate — a 307/308 to http would.
      redirect: "manual",
      signal:
        opts.signal !== undefined
          ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    log.debug(
      `cloud rerank request failed, keeping pre-rerank order: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (!res.ok) {
    log.debug(`cloud rerank endpoint returned HTTP ${res.status}; keeping pre-rerank order`);
    return null;
  }

  let parsed: RerankWireResponse;
  try {
    // SAFETY: res.json() returns the unparsed body; every consumed field is
    // validated with Number guards in mapWireResults below.
    parsed = (await res.json()) as RerankWireResponse;
  } catch {
    log.debug("cloud rerank returned malformed JSON; keeping pre-rerank order");
    return null;
  }

  const rankedIds = mapWireResults(parsed, ids);
  if (rankedIds === null) {
    log.debug("cloud rerank response carried no usable results; keeping pre-rerank order");
    return null;
  }

  if (opts.cache && opts.cacheEnabled) {
    opts.cache.set(key, rankedIds, opts.cacheTtlMs);
  }
  return rankedIds;
}
