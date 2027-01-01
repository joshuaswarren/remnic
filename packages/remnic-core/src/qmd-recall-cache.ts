import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import type { EmbeddingFallback } from "./embedding-fallback.js";
import type { HostEmbeddingProvider } from "./host-embedding-provider.js";
import type { EmbedHelper } from "./search/embed-helper.js";
import type { PluginConfig, RecallPlanMode } from "./types.js";
import type { SearchQueryOptions } from "./search/port.js";

type QmdRecallCacheEntry = {
  value: unknown;
  cachedAtMs: number;
};

export type QmdRecallCacheSource = "fresh" | "stale";

export interface QmdRecallCacheHit<T> {
  value: T;
  source: QmdRecallCacheSource;
  ageMs: number;
}

export interface QmdRecallCacheKeyOptions {
  query: string;
  namespaces: string[];
  recallMode: RecallPlanMode;
  maxResults: number;
  memoryDir?: string;
  collection?: string;
  searchOptions?: SearchQueryOptions;
  // QMD search/subprocess strategies change the recalled results, so they must
  // participate in the cache key — otherwise a different strategy's cached QMD
  // phase is served within the TTL (gotcha #37). Issue #1335 (codex review #1422).
  searchStrategy?: string;
  subprocessStrategy?: string;
  // Admission context — a cache that stores POST-admission rows must key on
  // the inputs that decided admission; re-admission on a hit only drops rows.
  asOfMs?: number;
  stateViewActive?: boolean;
  requestingConnector?: string;
}

const qmdRecallCache = new Map<string, QmdRecallCacheEntry>();
let epoch = 0;
const scope = new AsyncLocalStorage<{ key: string; epoch: number; ttlMs: number; maxEntries: number }>();

export function recallCacheEpoch(): number {
  return epoch;
}

export function recallCacheScopeKey(): string {
  return scope.getStore()?.key ?? "";
}

// Bind only authorized retrieval work, never document indexing or semantic dedup.
export function createRecallCacheScope(
  config: PluginConfig,
  context: { namespaces: string[]; principal?: string; connector?: string; query: string },
) {
  const key = createHash("sha256").update(JSON.stringify([
    config.memoryDir, config.searchBackend, config.qmdCollection, context, tokenCapabilityStore.getStore(),
  ])).digest("hex");
  const request = { key, epoch, ttlMs: config.qmdRecallCacheTtlMs, maxEntries: config.qmdRecallCacheMaxEntries };
  return <T>(run: () => T): T => scope.run(request, run);
}

// Provider/config objects can carry credentials. Neither they nor query text belong in the map.
type EmbeddingAdapter = EmbedHelper | EmbeddingFallback | HostEmbeddingProvider;
const adapterIds = new WeakMap<EmbeddingAdapter, number>();
let nextAdapterId = 0;

function adapterId(adapter: EmbeddingAdapter): number {
  const id = adapterIds.get(adapter) ?? ++nextAdapterId;
  adapterIds.set(adapter, id);
  return id;
}

export function queryEmbeddingKey(
  adapter: EmbedHelper | EmbeddingFallback,
  provider: { type: string; model: string; endpoint?: string; hostProvider?: HostEmbeddingProvider },
  text: string,
): string {
  return "embedding:" + createHash("sha256").update(JSON.stringify([
    adapterId(adapter), provider.type, provider.model, provider.endpoint,
    provider.hostProvider && adapterId(provider.hostProvider), text,
  ])).digest("hex");
}

export function getHotQuery<T>(key: string): T | undefined {
  const request = scope.getStore();
  if (!request || request.ttlMs <= 0) return;
  return getCachedQmdRecall<T>(key, { freshTtlMs: request.ttlMs, staleTtlMs: 0 })?.value;
}

export function setHotQuery<T>(key: string, value: T): void {
  const request = scope.getStore();
  if (!request || request.ttlMs <= 0) return;
  setCachedQmdRecall(key, value, { maxEntries: request.maxEntries });
}


function cloneCacheValue<T>(value: T): T {
  return structuredClone(value);
}

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizePathScope(pathValue: string | undefined): string {
  if (typeof pathValue !== "string") return "";
  return pathValue.trim().replace(/\\/g, "/");
}

function normalizeSearchOptions(
  options: SearchQueryOptions | undefined,
): Record<string, unknown> {
  if (!options) return {};
  return Object.fromEntries(
    Object.entries(options)
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function buildQmdRecallCacheKey(
  options: QmdRecallCacheKeyOptions,
): string {
  return JSON.stringify({
    query: normalizeQuery(options.query),
    namespaces: [...options.namespaces].sort(),
    recallMode: options.recallMode,
    maxResults: options.maxResults,
    memoryDir: normalizePathScope(options.memoryDir),
    collection: options.collection ?? "",
    searchOptions: normalizeSearchOptions(options.searchOptions),
    searchStrategy: options.searchStrategy ?? "",
    subprocessStrategy: options.subprocessStrategy ?? "",
    asOfMs: options.asOfMs ?? 0,
    stateViewActive: options.stateViewActive ?? false,
    requestingConnector: options.requestingConnector ?? "",
  });
}

export function getCachedQmdRecall<T>(
  cacheKey: string,
  options: {
    freshTtlMs: number;
    staleTtlMs: number;
  },
): QmdRecallCacheHit<T> | null {
  const request = scope.getStore();
  if (request && (request.epoch !== epoch || request.maxEntries <= 0)) return null;
  const key = recallCacheScopeKey() + cacheKey;
  const entry = qmdRecallCache.get(key);
  if (!entry) return null;

  const ageMs = Date.now() - entry.cachedAtMs;
  qmdRecallCache.delete(key);
  if (ageMs < 0 || ageMs >= Math.max(options.freshTtlMs, options.staleTtlMs)) return null;
  qmdRecallCache.set(key, entry);
  const source = ageMs < options.freshTtlMs ? "fresh" : "stale";
  // SAFETY: each retrieval stage owns a distinct key prefix and reads the same shape it wrote.
  return { value: cloneCacheValue(entry.value as T), source, ageMs };
}

export function setCachedQmdRecall<T>(
  cacheKey: string,
  value: T,
  options: { maxEntries: number },
): void {
  const request = scope.getStore();
  if (request && request.epoch !== epoch) return;
  const key = recallCacheScopeKey() + cacheKey;
  qmdRecallCache.delete(key);
  if (options.maxEntries <= 0) return;

  qmdRecallCache.set(key, {
    value: cloneCacheValue(value),
    cachedAtMs: Date.now(),
  });

  while (qmdRecallCache.size > options.maxEntries) {
    const oldestKey = qmdRecallCache.keys().next().value;
    if (typeof oldestKey !== "string") break;
    qmdRecallCache.delete(oldestKey);
  }
}

export function clearQmdRecallCache(): void {
  epoch++;
  qmdRecallCache.clear();
}

/** Number of cached recall entries. Used by the cache-layer registry in
 *  memory-cache.ts (`ALL_CACHE_LAYERS`) and its fitness tests (issue #1535). */
export function qmdRecallCacheSize(): number {
  return qmdRecallCache.size;
}
