/**
 * Provider-dispatched recall rerank (issue #3867).
 *
 * Every `rerankProvider` value shares one pipeline: the same `(namespace,
 * path)` candidate ids and the same candidate cap. The ranker differs: "local"
 * is an LLM prompt, "cloud" a `/v1/rerank` cross-encoder, and "lexical" runs in
 * process, so it needs no timeout or cache. Centralizing the dispatch keeps the
 * hot-tier (recall-internal) and cold-tier (recall-search-pipeline) call sites
 * identical — fallback parity — and the whole stage is fail-open: a null
 * ranked list returns `results` untouched.
 */
import { rerankLocalOrNoop, reorderByRankedKeys, type RerankCache } from "./rerank.js";
import { rerankCloudOrNoop } from "./rerank-cloud.js";
import { rerankLexical } from "./rerank-lexical.js";
import type { PluginConfig, QmdSearchResult } from "./types.js";

/** Structural match for `rerankLocalOrNoop`'s `local` client and the deps' `fastLlmForRerank`. */
export interface RecallRerankLocalClient {
  chatCompletion: (
    messages: Array<{ role: string; content: string }>,
    options?: {
      maxTokens?: number;
      temperature?: number;
      timeoutMs?: number;
      operation?: string;
      priority?: "recall-critical" | "background";
      signal?: AbortSignal;
    },
  ) => Promise<{ content: string } | null>;
}

export interface RecallRerankProviderOptions {
  provider: PluginConfig["rerankProvider"];
  query: string;
  results: QmdSearchResult[];
  local: RecallRerankLocalClient;
  cloudUrl?: string;
  cloudModel?: string;
  cloudApiKeyEnv?: string;
  timeoutMs: number;
  maxCandidates: number;
  cache?: RerankCache;
  cacheEnabled: boolean;
  cacheTtlMs: number;
  /** Step deadline/request signal, forwarded to the local client and the cloud transport. */
  signal?: AbortSignal;
}

export async function applyRecallRerankProvider(
  opts: RecallRerankProviderOptions,
): Promise<QmdSearchResult[]> {
  const { provider } = opts;
  if (provider !== "local" && provider !== "cloud" && provider !== "lexical") return opts.results;

  // (namespace, path) id so cross-namespace same-path hits don't collapse;
  // LLM-safe + cache-stable (#2020).
  const rerankId = (r: QmdSearchResult): string => `${r.namespace ?? ""}|${r.path}`;
  const shared = {
    query: opts.query,
    candidates: opts.results.slice(0, opts.maxCandidates).map((r) => ({
      id: rerankId(r),
      snippet: r.snippet || r.path,
    })),
    enabled: true,
    timeoutMs: opts.timeoutMs,
    maxCandidates: opts.maxCandidates,
    cache: opts.cache,
    cacheEnabled: opts.cacheEnabled,
    cacheTtlMs: opts.cacheTtlMs,
  };
  let ranked: string[] | null;
  if (provider === "lexical") {
    ranked = rerankLexical(shared.query, shared.candidates);
  } else if (provider === "local") {
    ranked = await rerankLocalOrNoop({ ...shared, local: opts.local, signal: opts.signal });
  } else {
    ranked = await rerankCloudOrNoop({
      ...shared,
      url: opts.cloudUrl,
      model: opts.cloudModel,
      apiKeyEnv: opts.cloudApiKeyEnv,
      signal: opts.signal,
    });
  }
  if (ranked && ranked.length > 0) {
    const reordered = reorderByRankedKeys(opts.results, ranked, rerankId);
    // Carry the ranking into effectiveScore: downstream MMR and claim-dedup
    // prefer it over raw `score`, and position alone never reaches them.
    // Rank-normalized matches the field's documented scale; raw `score`
    // stays untouched for confidence checks, and a failed rerank leaves
    // every field unchanged.
    const n = reordered.length;
    return reordered.map((r, i) => ({ ...r, effectiveScore: (n - i) / n }));
  }
  return opts.results;
}
