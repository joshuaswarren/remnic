//! Stale-while-revalidate cache for the assembled proactive-signals recall
//! section. Extracted from proactive-surfacing.ts for the file-size ratchet;
//! the collector itself stays there and is passed in as `compute`.

import { resolveCreationMemoryCapabilities } from "./capabilities.js";
import type { MaybeBuildProactiveSignalsOptions } from "./proactive-surfacing.js";

const DEFAULT_PROACTIVE_MAX_WAIT_MS = 150;

const DEFAULT_PROACTIVE_SECTION_CACHE_TTL_MS = 30_000;
const MAX_PROACTIVE_SECTION_CACHE_ENTRIES = 32;
/** Serve a stale section at most this long past its fetch; past it the entry
 *  is dropped and the recall pays a bounded cold build — matching the
 *  question reader's QUESTIONS_STALE_SERVE_MAX_MS (memory-read-store.ts) so a
 *  permanently failing refresh cannot keep serving resolved questions. */
const PROACTIVE_SECTION_STALE_SERVE_MAX_MS = 10 * 60_000;

interface CachedProactiveSection {
  fetchedAtMs: number;
  section: string | null;
}

export interface ProactiveSectionComputation {
  section: string | null;
  /** True when every collector settled inside the wait budget — only a
   *  settled result is safe to cache (a deadline-cut build is partial). */
  settled: boolean;
}

const proactiveSectionCache = new Map<string, CachedProactiveSection>();
const proactiveSectionInflight = new Map<string, Promise<ProactiveSectionComputation>>();
const proactiveSectionRefreshes = new Set<string>();
/** Collector-level single-flight maps live in proactive-surfacing.ts, which
 *  imports this module — a registered hook lets invalidation retire them
 *  without an import cycle. */
const proactiveSectionInvalidationHooks = new Set<() => void>();
/** Bumped by invalidateProactiveSignalsSectionCache so a refresh or cold
 *  build that started before a question write cannot publish its
 *  pre-write snapshot into the section cache. */
let proactiveSectionEpoch = 0;

/** Drop every cached and in-flight proactive section. Question writes and
 *  resolutions change collector output without touching any cache-key
 *  input, so storage invalidation calls this to keep resolved questions
 *  from resurfacing for the SWR TTL. */
export function invalidateProactiveSignalsSectionCache(): void {
  proactiveSectionEpoch += 1;
  proactiveSectionCache.clear();
  proactiveSectionRefreshes.clear();
  // Drop in-flight cold builds too: a joiner must not receive a section that
  // started before the write (the epoch guard only blocks its cache publish).
  proactiveSectionInflight.clear();
  for (const hook of proactiveSectionInvalidationHooks) hook();
}

/** Register an extra invalidation action (e.g. a collector's own in-flight
 *  dedup map) so invalidation drops pre-write reads at every layer. */
export function registerProactiveInvalidationHook(hook: () => void): void {
  proactiveSectionInvalidationHooks.add(hook);
}

function setProactiveSectionCache(key: string, entry: CachedProactiveSection): void {
  if (proactiveSectionCache.has(key)) {
    proactiveSectionCache.delete(key);
  } else if (proactiveSectionCache.size >= MAX_PROACTIVE_SECTION_CACHE_ENTRIES) {
    const oldestKey = proactiveSectionCache.keys().next().value;
    if (oldestKey !== undefined) proactiveSectionCache.delete(oldestKey);
  }
  proactiveSectionCache.set(key, entry);
}

function proactiveSectionCacheKey(options: MaybeBuildProactiveSignalsOptions): string {
  const caps = resolveCreationMemoryCapabilities(options.config);
  // Cache keys use the caller's dir strings verbatim: storage doubles in
  // tests can leave `dir` unset, and a key only needs to distinguish
  // contexts — spelling variants of one dir merely occupy separate slots.
  const normalizeSources = (
    sources: ReadonlyArray<{
      dir: string;
      corpusVersion?: number;
      cacheKeyId?: string;
      hotCacheEnabled?: boolean;
      hotCacheTtlMs?: number;
      readMemoryByPath?: unknown;
    }>,
  ): unknown[] =>
    sources
      .map((s) => [
        s.dir ?? null,
        s.corpusVersion ?? null,
        s.cacheKeyId ?? null,
        s.hotCacheEnabled ?? null,
        s.hotCacheTtlMs ?? null,
        s.readMemoryByPath !== undefined,
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return JSON.stringify({
    dir: options.memoryDir ?? null,
    dirs: options.memoryDirs ? normalizeSources(options.memoryDirs.map((dir) => ({ dir }))) : null,
    sources: options.memoryDirSources ? normalizeSources(options.memoryDirSources) : null,
    corpusVersion: options.corpusVersion ?? null,
    questionCacheKeyId: options.questionCacheKeyId ?? null,
    namespace: options.namespace ?? null,
    caps,
    hasReadAll: options.readAllMemories !== undefined,
    hasQuestions: options.readQuestions !== undefined,
    hasList: options.listContradictions !== undefined,
  });
}

function scheduleProactiveSectionRefresh(
  key: string,
  options: MaybeBuildProactiveSignalsOptions,
  clock: () => number,
  compute: (o: MaybeBuildProactiveSignalsOptions) => Promise<ProactiveSectionComputation>,
): void {
  if (proactiveSectionRefreshes.has(key)) return;
  proactiveSectionRefreshes.add(key);
  const epoch = proactiveSectionEpoch;
  void compute(options)
    .then((result) => {
      if (result.settled && epoch === proactiveSectionEpoch) {
        setProactiveSectionCache(key, { fetchedAtMs: clock(), section: result.section });
      }
    })
    .catch(() => {})
    .finally(() => proactiveSectionRefreshes.delete(key));
}

export async function serveProactiveSignalsSection(
  options: MaybeBuildProactiveSignalsOptions,
  compute: (o: MaybeBuildProactiveSignalsOptions) => Promise<ProactiveSectionComputation>,
): Promise<string | null> {
  if (!options.enabled) return null;
  if (options.asOfMs !== undefined) return null;
  const clock = options.now ?? Date.now;
  // A caller-supplied swrTtlMs above the stale-serve bound must not widen
  // the bound: the fresh-hit check below runs before the stale check, so
  // an unclamped TTL would serve entries older than the maximum age.
  const ttlMs = Math.min(
    options.swrTtlMs ?? DEFAULT_PROACTIVE_SECTION_CACHE_TTL_MS,
    PROACTIVE_SECTION_STALE_SERVE_MAX_MS,
  );
  // A contributing store that disabled its hot cache also disables the
  // section cache: `enabled=false` is a compatibility guarantee, not a hint.
  const cacheOptOut = options.memoryDirSources?.some((s) => s.hotCacheEnabled === false) === true;
  if (ttlMs <= 0 || cacheOptOut) {
    return (await compute(options)).section;
  }
  const key = proactiveSectionCacheKey(options);
  const cached = proactiveSectionCache.get(key);
  if (cached && clock() - cached.fetchedAtMs < ttlMs) return cached.section;
  if (cached && clock() - cached.fetchedAtMs < PROACTIVE_SECTION_STALE_SERVE_MAX_MS) {
    // Stale-while-revalidate: recall never waits on the refresh — the last
    // settled section serves now and the bounded recompute lands for the
    // next call. A failed or deadline-cut refresh keeps the stale entry,
    // bounded by PROACTIVE_SECTION_STALE_SERVE_MAX_MS above.
    scheduleProactiveSectionRefresh(key, options, clock, compute);
    return cached.section;
  }
  if (cached) proactiveSectionCache.delete(key);
  const pending = proactiveSectionInflight.get(key);
  if (pending) {
    // A shared cold build may outlive this caller's own wait budget: bound
    // the join the same way a private compute would be bounded.
    const maxWaitMs = options.maxWaitMs ?? DEFAULT_PROACTIVE_MAX_WAIT_MS;
    let joinTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.then((result) => result.section),
        new Promise<null>((resolve) => {
          joinTimer = setTimeout(() => resolve(null), maxWaitMs);
        }),
      ]);
    } finally {
      if (joinTimer !== undefined) clearTimeout(joinTimer);
    }
  }
  const epoch = proactiveSectionEpoch;
  const flight = compute(options).then((result) => {
    // Clear only this flight's entry: invalidation (or an over-age drop) may
    // already have replaced it with a newer build.
    if (proactiveSectionInflight.get(key) === flight) proactiveSectionInflight.delete(key);
    if (result.settled && epoch === proactiveSectionEpoch) {
      setProactiveSectionCache(key, { fetchedAtMs: clock(), section: result.section });
    }
    return result;
  });
  proactiveSectionInflight.set(key, flight);
  return (await flight).section;
}

