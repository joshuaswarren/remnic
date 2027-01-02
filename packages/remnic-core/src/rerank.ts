import { createHash } from "node:crypto";
import { log } from "./logger.js";

export interface RerankCandidate {
  id: string;
  originalIndex: number;
}

export interface RerankScore {
  id: string;
  score: number;
}

export interface RerankCacheEntry {
  expiresAtMs: number;
  rankedIds: string[];
}

/** Snippet chars sent to the local rerank model (full snippets stay in storage). */
export const RERANK_LLM_SNIPPET_CHARS = 64;

/** Snippet chars sent to an HTTP `/v1/rerank` service (fits 77-token encoders with richer context). */
export const RERANK_HTTP_SNIPPET_CHARS = 280;

/** Hard cap on candidates included in one local rerank prompt (latency). */
export const RERANK_LLM_MAX_CANDIDATES = 8;

const RERANK_HTTP_DEFAULT_MODEL = "hailo-rerank";
const RERANK_HTTP_MIN_TIMEOUT_MS = 1;
const RERANK_HTTP_MAX_TIMEOUT_MS = 1000;
const RERANK_LOCAL_MAX_TIMEOUT_MS = 2500;

export interface HttpRerankOptions {
  url: string;
  model?: string;
  query: string;
  candidates: ReadonlyArray<{ id: string; snippet: string }>;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

interface HttpRerankWireResult {
  index?: number;
  relevance_score?: number;
}

interface HttpRerankWireResponse {
  results?: Array<HttpRerankWireResult | null> | null;
}

function parseHttpRerankUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return trimmed;
}

function mapHttpRerankResults(
  parsed: HttpRerankWireResponse | null,
  ids: readonly string[],
): string[] | null {
  if (parsed === null || parsed === undefined) return null;
  if (Array.isArray(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) return null;
  const results = parsed.results;
  if (!Array.isArray(results) || results.length !== ids.length) return null;

  const scored: Array<{ index: number; score: number }> = [];
  const seen = new Set<number>();
  for (const item of results) {
    if (item === null || item === undefined) return null;
    if (Array.isArray(item) || Object.getPrototypeOf(item) !== Object.prototype) return null;
    const index = item.index;
    const score = item.relevance_score;
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= ids.length) {
      return null;
    }
    if (seen.has(index)) return null;
    if (score === undefined || !Number.isFinite(score)) return null;
    seen.add(index);
    scored.push({ index, score });
  }
  if (scored.length !== ids.length) return null;
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score > a.score ? 1 : -1;
    return a.index - b.index;
  });
  return scored.map((entry) => ids[entry.index]!);
}

function httpCacheScope(url: string, model: string): string {
  // Hash endpoint + model so cache partitions never retain URL credentials in memory keys.
  const digest = createHash("sha256").update(`${url}\0${model}`).digest("hex");
  return `http:${digest}`;
}

async function awaitWithHardDeadline<T>(
  startWork: () => Promise<T>,
  deadlineMs: number,
  limitController: AbortController,
  externalSignal?: AbortSignal,
): Promise<{ settled: true; value: T } | { settled: false }> {
  if (deadlineMs - Date.now() <= 0) {
    if (!limitController.signal.aborted) limitController.abort();
    return { settled: false };
  }
  const work = startWork();
  const remainingMs = deadlineMs - Date.now();
  if (externalSignal?.aborted || limitController.signal.aborted || remainingMs <= 0) {
    if (!limitController.signal.aborted) limitController.abort();
    void work.catch(() => {});
    return { settled: false };
  }
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
    };
    const onStop = () => {
      if (done) return;
      done = true;
      cleanup();
      if (!limitController.signal.aborted) limitController.abort();
      void work.catch(() => {});
      resolve({ settled: false });
    };
    const onAbort = () => onStop();
    const timer = setTimeout(onStop, remainingMs);
    if (externalSignal) {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
    work.then(
      (value) => {
        if (done) return;
        done = true;
        cleanup();
        if (Date.now() > deadlineMs || externalSignal?.aborted || limitController.signal.aborted) {
          if (!limitController.signal.aborted) limitController.abort();
          resolve({ settled: false });
          return;
        }
        resolve({ settled: true, value });
      },
      (err) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Call a Cohere/Jina/vLLM/Hailo-10H compatible HTTP `POST /v1/rerank` service.
 * Returns ranked candidate IDs best-first, or `null` to fail open on any error.
 */
export async function tryHttpRerank(opts: HttpRerankOptions): Promise<string[] | null> {
  const url = parseHttpRerankUrl(opts.url);
  if (url === null || opts.candidates.length === 0 || opts.signal?.aborted) return null;

  const rawTimeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : RERANK_HTTP_MAX_TIMEOUT_MS;
  if (rawTimeout <= 0) return null;

  const ids = opts.candidates.map((c) => c.id);
  const model = opts.model?.trim() || RERANK_HTTP_DEFAULT_MODEL;
  const httpTimeoutMs = Math.trunc(
    Math.max(RERANK_HTTP_MIN_TIMEOUT_MS, Math.min(rawTimeout, RERANK_HTTP_MAX_TIMEOUT_MS)),
  );
  const httpDeadlineMs = Date.now() + httpTimeoutMs;
  const limit = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, limit.signal]) : limit.signal;
  const doFetch = opts.fetchImpl ?? fetch;

  const raced = await awaitWithHardDeadline(
    () =>
      (async (): Promise<string[] | null> => {
        let res: Response;
        try {
          res = await doFetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              query: opts.query,
              documents: opts.candidates.map((c) => clampSnippet(c.snippet, RERANK_HTTP_SNIPPET_CHARS)),
              top_n: opts.candidates.length,
              return_documents: false,
            }),
            redirect: "manual",
            signal,
          });
        } catch (err) {
          const errName = err instanceof Error && err.name ? err.name : "UnknownError";
          log.debug(`http rerank request failed (${errName}); falling back to local llm`);
          return null;
        }

        if (signal.aborted || Date.now() > httpDeadlineMs) {
          void res.body?.cancel().catch(() => {});
          return null;
        }

        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          log.debug(`http rerank returned HTTP ${res.status}; falling back to local llm`);
          return null;
        }

        let parsed: HttpRerankWireResponse | null;
        try {
          // SAFETY: res.json() returns an unparsed JSON value; mapHttpRerankResults strictly validates
          // plain-object shape, unique integer indices in [0, take), and finite numeric relevance_score.
          parsed = (await res.json()) as HttpRerankWireResponse | null;
        } catch {
          log.debug("http rerank returned malformed JSON; falling back to local llm");
          return null;
        }

        if (signal.aborted || Date.now() > httpDeadlineMs) return null;

        const rankedIds = mapHttpRerankResults(parsed, ids);
        if (rankedIds === null) {
          log.debug("http rerank response failed validation; falling back to local llm");
          return null;
        }
        return rankedIds;
      })(),
    httpDeadlineMs,
    limit,
    opts.signal,
  );
  if (!raced.settled) {
    log.debug("http rerank exceeded deadline; falling back to local llm");
    return null;
  }
  return raced.value;
}

/** Decode budget scales with id count so long order lists are not truncated. */
export function rerankOutputTokenBudget(candidateCount: number): number {
  if (candidateCount <= 0) return 48;
  return Math.min(256, 24 + candidateCount * 10);
}

type RerankJsonValue =
  | string
  | number
  | boolean
  | null
  | RerankJsonValue[]
  | { [key: string]: RerankJsonValue };

type RerankOrderPayload = { order: string[] };

function tryParseOrderPayload(raw: string): RerankOrderPayload | null {
  let value: RerankJsonValue;
  try {
    // SAFETY: JSON.parse returns only JSON-shaped values, which match `RerankJsonValue`.
    value = JSON.parse(raw) as RerankJsonValue;
  } catch {
    return null;
  }
  if (value === null || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype) return null;
  // SAFETY: guards above established a plain object record; we only read `order` next.
  const record = value as { order?: RerankJsonValue };
  const orderField = record.order;
  if (!Array.isArray(orderField)) return null;
  const order: string[] = [];
  for (const entry of orderField) {
    // Models return the numeric labels of the prompt as numbers as often as strings.
    if (Object.is(entry, String(entry)) || Object.is(entry, Number(entry))) order.push(String(entry));
  }
  if (order.length === 0) return null;
  return { order };
}

export class RerankCache {
  private entries = new Map<string, RerankCacheEntry>();

  get(key: string): string[] | null {
    const e = this.entries.get(key);
    if (!e) return null;
    if (Date.now() > e.expiresAtMs) {
      this.entries.delete(key);
      return null;
    }
    return e.rankedIds.slice();
  }

  set(key: string, rankedIds: string[], ttlMs: number): void {
    this.entries.set(key, { rankedIds: rankedIds.slice(), expiresAtMs: Date.now() + ttlMs });
  }
}

/**
 * Parse a rerank response (JSON) and return candidates sorted by score.
 *
 * Rules:
 * - Unknown IDs in the response are ignored.
 * - Candidates missing from the response keep relative order after scored ones.
 * - Stable tie-breaker: originalIndex ascending.
 */
function candidateKey(c: RerankCandidate): string {
  return `${c.id}\0${c.originalIndex}`;
}

function rankedFromOrder(
  order: string[],
  candidates: RerankCandidate[]
): Array<RerankCandidate & { score?: number }> {
  const byId = new Map<string, RerankCandidate[]>();
  for (const c of candidates) {
    const bucket = byId.get(c.id);
    if (bucket) bucket.push(c);
    else byId.set(c.id, [c]);
  }
  const seen = new Set<string>();
  const ranked: Array<RerankCandidate & { score?: number }> = [];
  for (const id of order) {
    const bucket = byId.get(id);
    if (!bucket) continue;
    for (const c of bucket) {
      const key = candidateKey(c);
      if (seen.has(key)) continue;
      seen.add(key);
      ranked.push({ ...c });
    }
  }
  for (const c of candidates) {
    const key = candidateKey(c);
    if (!seen.has(key)) ranked.push({ ...c });
  }
  return ranked;
}

/** True when the model reply carried a parseable `order` rerank we should cache. */
export function rerankModelReplyIsStructured(raw: string): boolean {
  return tryParseOrderPayload(raw) !== null;
}

export function parseRerankResponse(
  raw: string,
  candidates: RerankCandidate[]
): Array<RerankCandidate & { score?: number }> {
  const byId = new Map<string, RerankCandidate>();
  for (const c of candidates) byId.set(c.id, c);

  const orderPayload = tryParseOrderPayload(raw);
  if (orderPayload) return rankedFromOrder(orderPayload.order, candidates);

  const scores = new Map<string, number>();
  try {
    const parsed = JSON.parse(raw) as { scores?: Array<Partial<RerankScore>> };
    if (Array.isArray(parsed.scores)) {
      for (const s of parsed.scores) {
        if (!s || typeof s.id !== "string") continue;
        if (!byId.has(s.id)) continue;
        if (typeof s.score !== "number" || !Number.isFinite(s.score)) continue;
        scores.set(s.id, s.score);
      }
    }
  } catch {
    // Ignore parse errors and fall back to original order.
  }

  const withScore = candidates.map((c) => ({
    ...c,
    score: scores.get(c.id),
  }));

  return withScore.sort((a, b) => {
    const as = a.score;
    const bs = b.score;
    if (typeof as === "number" && typeof bs === "number") {
      if (bs !== as) return bs - as;
      return a.originalIndex - b.originalIndex;
    }
    if (typeof as === "number") return -1;
    if (typeof bs === "number") return 1;
    return a.originalIndex - b.originalIndex;
  });
}

export function stableKey(query: string, ids: string[], scope?: string): string {
  // Keep candidate boundaries explicit; candidate IDs are arbitrary strings.
  const normalizedQuery = query.trim().toLowerCase();
  return scope === undefined
    ? JSON.stringify([normalizedQuery, ids])
    : JSON.stringify([scope, normalizedQuery, ids]);
}

export function clampSnippet(snippet: string, maxChars: number): string {
  const s = snippet.replace(/\s+/g, " ").trim();
  return s.length > maxChars ? s.slice(0, maxChars) : s;
}

export async function rerankLocalOrNoop(opts: {
  query: string;
  candidates: Array<{ id: string; snippet: string }>;
  local: {
    chatCompletion: (
      messages: Array<{ role: string; content: string }>,
      options?: {
        maxTokens?: number;
        temperature?: number;
        timeoutMs?: number;
        operation?: string;
        priority?: "recall-critical" | "background";
        signal?: AbortSignal;
      }
    ) => Promise<{ content: string } | null>;
  };
  enabled: boolean;
  /** Limit for the whole rerank, the wait for the model included. */
  timeoutMs: number;
  maxCandidates: number;
  cache?: RerankCache;
  cacheEnabled: boolean;
  cacheTtlMs: number;
  /** Aborts when the recall no longer waits for this rerank. */
  signal?: AbortSignal;
  /** Optional HTTP `/v1/rerank` endpoint (falls back to `REMNIC_RERANK_URL`). */
  rerankUrl?: string;
  /** Model name for HTTP `/v1/rerank` (falls back to `REMNIC_RERANK_MODEL` or `"hailo-rerank"`). */
  rerankModel?: string;
  /** Injectable fetch implementation for deterministic HTTP rerank tests. */
  fetchImpl?: typeof fetch;
}): Promise<string[] | null> {
  if (!opts.enabled) return null;

  const take = Math.min(opts.maxCandidates, RERANK_LLM_MAX_CANDIDATES, opts.candidates.length);
  const picked = opts.candidates.slice(0, take);
  const ids = picked.map((c) => c.id);
  if (ids.length <= 1) return ids;

  const rawRerankUrl =
    opts.rerankUrl !== undefined ? opts.rerankUrl : process.env.REMNIC_RERANK_URL?.trim();
  const validatedUrl = parseHttpRerankUrl(rawRerankUrl);
  const effectiveModel =
    opts.rerankModel?.trim() ||
    process.env.REMNIC_RERANK_MODEL?.trim() ||
    RERANK_HTTP_DEFAULT_MODEL;
  const llmCacheKey = stableKey(opts.query, ids, "llm");
  const httpCacheKey =
    validatedUrl !== null
      ? stableKey(opts.query, ids, httpCacheScope(validatedUrl, effectiveModel))
      : null;

  if (opts.cache && opts.cacheEnabled) {
    const cached = opts.cache.get(httpCacheKey ?? llmCacheKey);
    if (cached) return cached;
  }

  const totalBudgetMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(0, Math.min(opts.timeoutMs, RERANK_LOCAL_MAX_TIMEOUT_MS))
    : RERANK_LOCAL_MAX_TIMEOUT_MS;
  const deadlineMs = Date.now() + totalBudgetMs;

  let timeoutMs = totalBudgetMs;
  if (validatedUrl !== null) {
    const httpBudgetMs = Math.min(totalBudgetMs, RERANK_HTTP_MAX_TIMEOUT_MS);
    if (httpBudgetMs <= 0) return null;

    const httpRanked = await tryHttpRerank({
      url: validatedUrl,
      model: effectiveModel,
      query: opts.query,
      candidates: picked,
      timeoutMs: httpBudgetMs,
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    });
    if (httpRanked !== null) {
      if (opts.signal?.aborted || Date.now() > deadlineMs) {
        log.debug("http rerank finished after deadline; discarding late result");
        return null;
      }
      if (opts.cache && opts.cacheEnabled && httpCacheKey !== null) {
        opts.cache.set(httpCacheKey, httpRanked, opts.cacheTtlMs);
      }
      return httpRanked;
    }
    if (opts.signal?.aborted) {
      log.debug("local rerank stopped before it had an answer; keeping pre-rerank order");
      return null;
    }
    if (opts.cache && opts.cacheEnabled) {
      const cachedLlm = opts.cache.get(llmCacheKey);
      if (cachedLlm) return cachedLlm;
    }
    const llmRemainingMs = deadlineMs - Date.now();
    if (llmRemainingMs <= 0) {
      log.debug("local rerank budget exhausted after http rerank; keeping pre-rerank order");
      return null;
    }
    timeoutMs = llmRemainingMs;
  } else if (timeoutMs <= 0) {
    return null;
  }

  // Candidates go to the model as "1", "2", ... and not by id. Ids are file paths:
  // small models shorten them when they copy them back, a shortened id matches
  // nothing, and the whole ranking was dropped without a word. Labels are also a
  // fraction of the tokens, in the prompt and in the reply.
  const system =
    'Return JSON only: {"order":[number,...]} with the candidate numbers best-first. Every number exactly once.';
  const user = JSON.stringify({
    q: opts.query,
    c: picked.map((c, i) => [i + 1, clampSnippet(c.snippet, RERANK_LLM_SNIPPET_CHARS)]),
  });

  // The client runs one recall-critical request at a time and starts its own
  // timer only when a request's turn comes. Without a signal, a rerank that no
  // recall waits for any more still takes its turn, and the next recalls wait
  // behind it. Not AbortSignal.timeout(): it throws on a fractional limit.
  const limit = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, limit.signal]) : limit.signal;
  let res: { content: string } | null;
  try {
    const raced = await awaitWithHardDeadline(
      () =>
        opts.local.chatCompletion(
          [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          {
            maxTokens: rerankOutputTokenBudget(ids.length),
            temperature: 0.0,
            timeoutMs,
            operation: "rerank",
            priority: "recall-critical",
            signal,
          }
        ),
      deadlineMs,
      limit,
      opts.signal,
    );
    if (!raced.settled) {
      log.debug("local rerank stopped before it had an answer; keeping pre-rerank order");
      return null;
    }
    res = raced.value;
  } catch (err) {
    // The local client answers an abort with null, the gateway chain rejects.
    if (!signal.aborted) throw err;
    log.debug("local rerank stopped before it had an answer; keeping pre-rerank order");
    return null;
  }
  if (!res?.content) return null;
  if (signal.aborted || Date.now() > deadlineMs) {
    log.debug("local rerank finished after deadline; discarding late result");
    return null;
  }

  const parsed = parseRerankResponse(
    res.content,
    ids.map((_, i) => ({ id: String(i + 1), originalIndex: i }))
  );
  const rankedIds = parsed.map((p) => ids[p.originalIndex]!);

  if (opts.cache && opts.cacheEnabled && rerankModelReplyIsStructured(res.content)) {
    opts.cache.set(llmCacheKey, rankedIds, opts.cacheTtlMs);
  }

  return rankedIds;
}

/**
 * Reorder `results` to match `rankedKeys` (a ranker's output order), keying by
 * `keyOf`. Items not present in `rankedKeys` are appended in their original
 * order. `keyOf` must return a stable identity (e.g. namespace-qualified) so
 * same-relative-path items across namespaces are not conflated.
 */
export function reorderByRankedKeys<T>(
  results: readonly T[],
  rankedKeys: readonly string[],
  keyOf: (item: T) => string,
): T[] {
  const byKey = new Map(results.map((r) => [keyOf(r), r]));
  const reordered: T[] = [];
  for (const key of rankedKeys) {
    const it = byKey.get(key);
    if (it) reordered.push(it);
  }
  const rankedSet = new Set(rankedKeys);
  for (const r of results) if (!rankedSet.has(keyOf(r))) reordered.push(r);
  return reordered;
}
