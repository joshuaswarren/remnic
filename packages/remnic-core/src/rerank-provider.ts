/**
 * Provider-dispatched recall rerank (issue #3867).
 *
 * Both `rerankProvider` values share one pipeline: the same `(namespace,
 * path)` candidate ids, the same candidate cap, timeout, and cache — only
 * the ranker differs ("local" LLM prompt vs "cloud" `/v1/rerank`
 * cross-encoder). Centralizing the dispatch keeps the hot-tier
 * (recall-internal) and cold-tier (recall-search-pipeline) call sites
 * identical — fallback parity — and the whole stage is fail-open: a null
 * ranked list returns `results` untouched.
 */
import { rerankLocalOrNoop, reorderByRankedKeys, type RerankCache } from "./rerank.js";
import { rerankCloudOrNoop } from "./rerank-cloud.js";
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
  /** Step deadline/request signal forwarded to the cloud transport. */
  signal?: AbortSignal;
}

export async function applyRecallRerankProvider(
  opts: RecallRerankProviderOptions,
): Promise<QmdSearchResult[]> {
  const { provider } = opts;
  if (provider !== "local" && provider !== "cloud") return opts.results;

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
  const ranked =
    provider === "local"
      ? await rerankLocalOrNoop({ ...shared, local: opts.local })
      : await rerankCloudOrNoop({
          ...shared,
          url: opts.cloudUrl,
          model: opts.cloudModel,
          apiKeyEnv: opts.cloudApiKeyEnv,
          signal: opts.signal,
        });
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
