import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import type { EntityFile, MemoryFile } from "./types.js";
import { countRelease, isHotReuseAllowed } from "./hot-cache-retention.js";
import {
  type RuleViewChange,
  expectRuleViewChange,
  forgetRuleViewChanges,
  ruleViewChangeAt,
  settleRuleViewChange,
} from "./storage/rule-view-changes.js";
import { clearEntityFiles, forgetEntityFiles } from "./storage/entity-file-reuse.js";
import {
  isFactHashIndexOffered,
  withdrawAllFactHashIndexes,
  withdrawFactHashIndex,
} from "./storage/fact-hash-index-handover.js";
import { clearQmdRecallCache, qmdRecallCacheSize } from "./qmd-recall-cache.js";
import { clearSearchableTokenCache, hasSearchableTokenCacheEntries } from "./direct-answer.js";

interface CacheEntry {
  memories: Map<string, MemoryFile>; // keyed by file path
  version: number;
  loadedAt: number;
  // Secure-store key identity that decrypted these memories (issue #1902, Codex
  // P1). "" for plaintext/locked stores. A manager only reads an entry whose
  // keyId matches its own, so a locked/unkeyed instance never sees content
  // another instance decrypted under a key for the same baseDir.
  keyId: string;
  // Effective TTL (ms) this entry was stored under (issue #1902, Codex Medium),
  // so the opportunistic sweep can evict abandoned corpora that are never
  // revisited. 0 = no TTL (never swept by age).
  ttlMs: number;
  // COS-825: per-file stat snapshot (path -> mtime+size) taken when the entry
  // was read from disk. Lets a version-mismatched entry be validated by
  // metadata instead of a full corpus re-read (the write path patches the
  // entry in place, so its contents are usually already current).
  stats?: HotCacheStatsSnapshot;
}

/** COS-825: one file's entry in a hot-cache stat snapshot. */
export interface HotCacheStatEntry {
  mtimeMs: number;
  size: number;
  /** Lets `keptMemory` reuse the scan's read. Absent when the file had changed too shortly before that read. */
  settledRead?: { ino: number; ctimeMs: number; readAtMs: number };
}

/** COS-825: per-file stat snapshot carried by a hot-cache entry. */
export type HotCacheStatsSnapshot = Map<string, HotCacheStatEntry>;

/** COS-825 diagnostics for the hot-memories read path. */
export const hotCacheReadStats = { validatedHits: 0, fullScans: 0 };

// Module-level singleton — shared across all StorageManager instances and sessions
const hotCacheByDir = new Map<string, CacheEntry>();
const archiveCacheByDir = new Map<string, CacheEntry>();

/**
 * Evict every hot entry whose own TTL has elapsed (issue #1902, Codex Medium).
 * Called opportunistically on each set so a long-running process that reads many
 * namespace/temporary roots and never revisits some of them still releases their
 * (potentially hundreds-of-MB) corpora within the TTL, instead of holding them
 * resident until an explicit global clear. O(entries) over a small map.
 */
function sweepExpiredHotEntries(now: number): void {
  for (const [dir, entry] of hotCacheByDir) {
    if (entry.ttlMs > 0 && now - entry.loadedAt > entry.ttlMs) hotCacheByDir.delete(dir);
  }
}

/**
 * Shared read gate for every versioned cache layer (issue #2481): serve an
 * entry only when its version and secure-store keyId match the caller.
 * `currentVersion === 0` means version tracking is unavailable (tests, fresh
 * installs) and always misses so disk is read. The TTL is a safety net for
 * external filesystem edits that bypass the version sentinel (issue #1902):
 * ttlMs <= 0 disables it, and on expiry the entry is evicted — not just
 * skipped — so a stale dir releases its resident corpus instead of lingering
 * until an explicit clear.
 */
function getVersionedCacheEntry<K, E extends { version: number; keyId: string; loadedAt: number }>(
  cache: Map<K, E>,
  key: K,
  currentVersion: number,
  keyId: string,
  ttlMs: number,
): E | null {
  if (currentVersion === 0) return null;
  const entry = cache.get(key);
  if (!entry || entry.version !== currentVersion || entry.keyId !== keyId) return null;
  if (ttlMs > 0 && Date.now() - entry.loadedAt > ttlMs) {
    cache.delete(key);
    return null;
  }
  return entry;
}

export function getCachedMemories(
  baseDir: string,
  currentVersion: number,
  keyId = "",
  ttlMs = 0,
): MemoryFile[] | null {
  const entry = getVersionedCacheEntry(hotCacheByDir, baseDir, currentVersion, keyId, ttlMs);
  return entry ? [...entry.memories.values()] : null;
}

/** What {@link getCachedMemories} would copy right now, or null. The same map means the same read of the store. */
export function servedHotMemories(
  baseDir: string,
  currentVersion: number,
  keyId: string,
  ttlMs: number,
): ReadonlyMap<string, MemoryFile> | null {
  return getVersionedCacheEntry(hotCacheByDir, baseDir, currentVersion, keyId, ttlMs)?.memories ?? null;
}

export function setCachedMemories(
  baseDir: string,
  memories: MemoryFile[],
  version: number,
  keyId = "",
  ttlMs = 0,
  stats?: HotCacheStatsSnapshot,
  // COS-825 follow-up: a scan that REUSED records from the previous entry
  // republishes that entry's loadedAt, so the TTL still measures the oldest
  // real read of the resident bytes and one real re-read happens per TTL.
  // A fresh loadedAt here would let an mtime-preserving edit hide forever.
  loadedAtOverride?: number,
): void {
  const map = new Map<string, MemoryFile>();
  for (const m of memories) map.set(m.path, m);
  const now = Date.now();
  hotCacheByDir.set(baseDir, {
    memories: map,
    version,
    loadedAt: loadedAtOverride ?? now,
    keyId,
    ttlMs,
    stats,
  });
  // Release abandoned corpora that expired but were never revisited (Codex Medium).
  sweepExpiredHotEntries(now);
}

/**
 * This process changed the file. Within one tick of the file system clock a
 * stamp can look the same before and after, so the old one proves nothing.
 */
export function unvouchHotPath(baseDir: string, filePath: string | undefined): void {
  if (filePath !== undefined) hotCacheByDir.get(baseDir)?.stats?.delete(filePath);
}

/**
 * Keep a finished scan that a write overtook. It may lack that write, so it is
 * stored under version 0, which no read, patch or re-key accepts as current. The
 * next read checks every file against the snapshot and re-reads only what changed.
 *
 * Without this, a store that changes faster than it can be read never gets a
 * cache entry at all, and every read starts from nothing.
 */
export function keepOvertakenScan(
  baseDir: string,
  memories: MemoryFile[],
  currentVersion: number,
  keyId: string,
  ttlMs: number,
  stats: HotCacheStatsSnapshot,
  loadedAt = Date.now(),
): void {
  if (!isHotReuseAllowed(baseDir)) return;
  const existing = hotCacheByDir.get(baseDir);
  if (existing && !(existing.ttlMs > 0 && Date.now() - existing.loadedAt > existing.ttlMs)) {
    const servable = existing.version === currentVersion;
    const readLater = existing.keyId === keyId && existing.stats !== undefined && existing.loadedAt > loadedAt;
    if (servable || readLater) return;
  }
  setCachedMemories(baseDir, memories, 0, keyId, ttlMs, stats, loadedAt);
}

/**
 * Run an invalidation for a change to exactly one known file. The entry is no
 * longer served, but stays as a reuse source like {@link keepOvertakenScan}
 * leaves one, without the stamp of that file.
 *
 * Only for a known file: a change that does not name its files may have restored
 * a file's old size and modification time, as offline sync can, and then the
 * stamps prove nothing. `changedPath` undefined drops the entry.
 */
export function invalidateForChangedFile(
  baseDir: string,
  changedPath: string | undefined,
  invalidate: (baseDir: string) => void,
): void {
  const entry = hotCacheByDir.get(baseDir);
  invalidate(baseDir);
  // A read that is running may already hold the old record of the unnamed file. It must not be kept either.
  if (changedPath === undefined) countRelease(baseDir);
  if (changedPath === undefined || !entry?.stats || !isHotReuseAllowed(baseDir)) return;
  entry.version = 0;
  entry.stats.delete(changedPath);
  hotCacheByDir.set(baseDir, entry);
}

/**
 * COS-825: the raw entry for stat validation. Returns the entry only when its
 * secure-store key identity matches AND it carries a stat snapshot; callers
 * validate the snapshot against disk and then promote via
 * {@link promoteHotCacheVersion}.
 */
export function getHotCacheEntry(
  baseDir: string,
  keyId: string,
): {
  memories: ReadonlyMap<string, MemoryFile>;
  stats: HotCacheStatsSnapshot;
  loadedAt: number;
} | null {
  const entry = hotCacheByDir.get(baseDir);
  if (!entry || entry.keyId !== keyId || !entry.stats) return null;
  return { memories: entry.memories, stats: entry.stats, loadedAt: entry.loadedAt };
}

/**
 * COS-825: after stat validation passes, re-key the patched entry to the
 * current corpus version and serve it — the equivalent of a fresh full read
 * without the read. Counts as a validated hit. `validated` is the entry the
 * caller checked: another scan may have replaced it meanwhile, and that one was
 * not checked.
 */
export function promoteHotCacheVersion(
  baseDir: string,
  version: number,
  keyId: string,
  validated: { memories: ReadonlyMap<string, MemoryFile> },
): MemoryFile[] | null {
  const entry = hotCacheByDir.get(baseDir);
  if (!entry || entry.memories !== validated.memories || entry.keyId !== keyId || version === 0) return null;
  entry.version = version;
  // loadedAt is deliberately NOT refreshed: the TTL is the recovery bound for
  // edits that preserve size and mtime, and resetting it here would let
  // repeated version churn defer that fresh scan indefinitely (COS-825 review
  // round 3).
  hotCacheReadStats.validatedHits++;
  return [...entry.memories.values()];
}

export function updateCacheOnWrite(baseDir: string, memory: MemoryFile, keyId = ""): void {
  const entry = hotCacheByDir.get(baseDir);
  // Only mutate an entry that belongs to THIS key identity (issue #1902, Codex
  // Medium). A concurrent differently-keyed manager may have replaced the
  // single hotCacheByDir slot during an awaited parse; inserting our decrypted
  // MemoryFile into its entry would leak plaintext across the key boundary.
  if (entry && entry.keyId === keyId) {
    entry.memories.set(memory.path, memory);
    // COS-825 review: a peer can rewrite the same path between our content
    // write and any stat we take, which would let the snapshot vouch the
    // peer's bytes for our content on every later validation. Drop ONLY this
    // path's stamp: validation still fails closed (an unstamped path can never
    // promote), while every other stamp is still vouched by its original
    // straddle-free read — so the next full scan can reuse unchanged records
    // instead of building a second corpus copy.
    entry.stats?.delete(memory.path);
  }
}

export function updateCacheOnDelete(baseDir: string, filePath: string, keyId = ""): void {
  const entry = hotCacheByDir.get(baseDir);
  if (entry && entry.keyId === keyId) {
    entry.memories.delete(filePath);
    entry.stats?.delete(filePath);
  }
}
// Archive cache — same pattern, separate store
export function getCachedArchivedMemories(
  baseDir: string,
  currentVersion: number,
  keyId = "",
): MemoryFile[] | null {
  // ttlMs 0: the archive cache has no age TTL; it is version-keyed and cleared
  // via invalidation.
  const entry = getVersionedCacheEntry(archiveCacheByDir, baseDir, currentVersion, keyId, 0);
  return entry ? [...entry.memories.values()] : null;
}

export function setCachedArchivedMemories(
  baseDir: string,
  memories: MemoryFile[],
  version: number,
  keyId = "",
): void {
  const map = new Map<string, MemoryFile>();
  for (const m of memories) map.set(m.path, m);
  // ttlMs: 0 — the archive cache has no age TTL; it is version-keyed and cleared
  // via invalidation. The field satisfies the shared CacheEntry shape (#1902).
  archiveCacheByDir.set(baseDir, { memories: map, version, loadedAt: Date.now(), keyId, ttlMs: 0 });
}

// Entity cache — same pattern as memory cache, but keyed by schema-aware parse inputs.
// COS-825: validity is the entities-dir listing snapshot (name, mtime, size)
// carried by the entry, NOT the memory-status version — status churns with
// unrelated memory lifecycle writes (supersede/archive/cleanup) and used to
// bust this cache on every recall under observe traffic. Entity-file changes
// always change the listing (and bump the entity-mutation version, which is
// part of the caller's cache key).
interface EntityCacheEntry {
  entities: EntityFile[];
  loadedAt: number;
  /** Snapshot of the entities dir at build time: name -> `${mtimeMs}:${size}`. */
  listing: ReadonlyMap<string, string>;
}

const entityCacheByDir = new Map<string, EntityCacheEntry>();

/** COS-825 diagnostics: a hit is a served cache entry whose listing validated. */
export const entityCacheStats = { hits: 0, rebuilds: 0 };

/**
 * Single normalization point for the entity-cache schema key (issue #1535).
 * BOTH the set/get key builder and the prefix invalidation derive from here so
 * `undefined` vs `""` (or any future normalization rule) can never diverge
 * between the write path and the invalidate path (rule 38 cousin).
 */
function normalizeEntitySchemaKey(schemaKey: string | undefined): string {
  return schemaKey ?? "";
}

/** Prefix shared by every entity-cache key for a dir, regardless of schemaKey. */
function entityCacheKeyPrefix(baseDir: string): string {
  return `${baseDir}\u0000`;
}

function buildEntityCacheKey(baseDir: string, schemaKey?: string): string {
  return `${entityCacheKeyPrefix(baseDir)}${normalizeEntitySchemaKey(schemaKey)}`;
}

export function getCachedEntities(baseDir: string, cacheKey: string): EntityCacheEntry | null {
  return entityCacheByDir.get(buildEntityCacheKey(baseDir, cacheKey)) ?? null;
}

export function setCachedEntities(
  baseDir: string,
  entities: EntityFile[],
  cacheKey: string,
  listing: ReadonlyMap<string, string>,
): void {
  entityCacheByDir.set(buildEntityCacheKey(baseDir, cacheKey), {
    entities,
    listing,
    loadedAt: Date.now(),
  });
}

export function invalidateCachedEntities(baseDir: string): void {
  const prefix = entityCacheKeyPrefix(baseDir);
  for (const key of entityCacheByDir.keys()) {
    if (key.startsWith(prefix)) entityCacheByDir.delete(key);
  }
}

// Derived caches — pre-filtered views invalidated alongside the main cache.
// These avoid O(146K) filter+map on every verified recall/rules call.
interface DerivedCacheEntry<T> {
  data: T;
  version: number; // matches the hot cache version it was derived from
  keyId: string; // secure-store key identity of the corpus it was derived from (#1902)
  loadedAt: number; // build time — bounds staleness from external edits via ttlMs (#1902)
  finishedAt?: number; // end of the build, when `loadedAt` is its start
}

const episodeMapByDir = new Map<string, DerivedCacheEntry<Map<string, MemoryFile>>>();
const ruleMemoriesByDir = new Map<string, DerivedCacheEntry<{ all: MemoryFile[]; byId: Map<string, MemoryFile> }>>();

export function getCachedEpisodeMap(
  baseDir: string,
  currentVersion: number,
  keyId = "",
  ttlMs = 0,
): Map<string, MemoryFile> | null {
  const entry = getVersionedCacheEntry(episodeMapByDir, baseDir, currentVersion, keyId, ttlMs);
  return entry ? entry.data : null;
}

/** Build and cache the episode memory map from the full memory list. */
export function setCachedEpisodeMap(
  baseDir: string,
  memories: MemoryFile[],
  version: number,
  cache = true,
  keyId = "",
): Map<string, MemoryFile> {
  const map = new Map<string, MemoryFile>();
  for (const m of memories) {
    if (m.frontmatter.status === "archived" || m.frontmatter.status === "forgotten") continue;
    if (m.frontmatter.memoryKind !== "episode") continue;
    map.set(m.frontmatter.id, m);
  }
  if (cache) episodeMapByDir.set(baseDir, { data: map, version, keyId, loadedAt: Date.now() });
  return map;
}

/** Get pre-filtered rule memories. Derived from hot cache. */
export function getCachedRuleMemories(
  baseDir: string,
  currentVersion: number,
  keyId = "",
  ttlMs = 0,
): { all: MemoryFile[]; byId: Map<string, MemoryFile> } | null {
  const entry = getVersionedCacheEntry(ruleMemoriesByDir, baseDir, currentVersion, keyId, ttlMs);
  return entry ? entry.data : null;
}

export const DERIVED_RULE_MEMORIES_LAYER = "derived-rule-memories";

type RuleMemoriesView = { all: MemoryFile[]; byId: Map<string, MemoryFile> };

/**
 * Apply recorded writes to the cached rule view until it reaches `version`. True means it is at least
 * that new. False means a change in between is unknown: the view is dropped and must be rebuilt. A
 * promise means a write in between is still being read back; ask again once it settles.
 */
export function advanceRuleView(baseDir: string, version: number): boolean | Promise<void> {
  const entry = ruleMemoriesByDir.get(baseDir);
  if (!entry) return false;
  while (entry.version < version) {
    const change = ruleViewChangeAt(baseDir, entry.version + 1, entry.keyId);
    if (change instanceof Promise) return change;
    if (change === null || !applyRuleViewChange(entry.data, change)) {
      ruleMemoriesByDir.delete(baseDir);
      return false;
    }
    entry.version += 1;
  }
  return true;
}

/** The cached rule view, brought up to the store's current version, or null if it must be rebuilt. */
export async function currentRuleView(
  baseDir: string,
  readVersion: () => number,
  keyId: string,
): Promise<DerivedCacheEntry<RuleMemoriesView> | null> {
  while (true) {
    const version = readVersion();
    const entry = ruleMemoriesByDir.get(baseDir);
    if (version === 0 || !entry || entry.keyId !== keyId) return null;
    const advanced = advanceRuleView(baseDir, version);
    if (advanced === true) return entry;
    if (advanced === false) return null;
    await advanced;
  }
}

/**
 * Cache a rule view that was read while the store was at `builtAt.version`, then apply the writes
 * made since. If one of those is unknown, a view that was already cached stays in place.
 */
export function publishRuleView(
  baseDir: string,
  data: RuleMemoriesView,
  builtAt: { version: number; loadedAt: number; keyId: string },
  currentVersion: number,
): void {
  const previous = ruleMemoriesByDir.get(baseDir);
  ruleMemoriesByDir.set(baseDir, { data, ...builtAt, finishedAt: Date.now() });
  if (advanceRuleView(baseDir, currentVersion) === false && previous) ruleMemoriesByDir.set(baseDir, previous);
}

export function ruleViewCached(baseDir: string): boolean {
  return ruleMemoriesByDir.has(baseDir);
}

/** Build and cache the rule memories from the full memory list. */
export function setCachedRuleMemories(
  baseDir: string,
  memories: MemoryFile[],
  version: number,
  cache = true,
  keyId = "",
): { all: MemoryFile[]; byId: Map<string, MemoryFile> } {
  const byId = new Map<string, MemoryFile>();
  const all: MemoryFile[] = [];
  for (const m of memories) {
    byId.set(m.frontmatter.id, m);
    if (
      m.frontmatter.category === "rule" &&
      m.frontmatter.status !== "archived" &&
      m.frontmatter.status !== "forgotten"
    ) {
      all.push(m);
    }
  }
  const result = { all, byId };
  if (cache) ruleMemoriesByDir.set(baseDir, { data: result, version, keyId, loadedAt: Date.now() });
  return result;
}

function isRuleMemoriesViewCandidate(memory: MemoryFile): boolean {
  return (
    memory.frontmatter.category === "rule" &&
    memory.frontmatter.status !== "archived" &&
    memory.frontmatter.status !== "forgotten"
  );
}

/**
 * Incrementally patch the cached rule view for ONE single-file write, instead
 * of dropping the derived cache on every corpus-version bump (issue #15477).
 *
 * A warm daemon wrote a memory, bumped the corpus sentinel, and then the next
 * recall's `searchVerifiedSemanticRules` missed its version-keyed rule cache
 * and called `readAllMemories()` — a scan of the whole corpus (140k+ files on a
 * busy store). The write path already knows the exact MemoryFile it just
 * parsed, so the rule view can be patched in place and re-keyed to the version
 * the write produced (exactly how the hot-memories layer is patched).
 *
 * Returns true when the entry was patched (and re-keyed). False leaves the
 * caller to evict as before: the entry is absent, belongs to another secure
 * key identity, or is not at the version this write started from (a peer bump
 * landed in between — its changes are unknown here, so a rescan is required).
 *
 * `loadedAt` is deliberately NOT refreshed: the TTL is the recovery bound for
 * edits that bypass the version sentinel, and resetting it would let a write
 * stream defer that fresh read indefinitely (same contract as
 * promoteHotCacheVersion / the hot-cache single-file re-key).
 */
export function patchCachedRuleMemoriesOnWrite(
  baseDir: string,
  change: { added?: MemoryFile; removedPath?: string },
  prevVersion: number,
  nextVersion: number,
  keyId = "",
): boolean {
  const entry = ruleMemoriesByDir.get(baseDir);
  if (!entry || entry.keyId !== keyId || entry.version !== prevVersion) return false;
  if (!applyRuleViewChange(entry.data, change)) return false;
  entry.version = nextVersion;
  return true;
}

/**
 * Mutate the view in place: `byId` can hold every memory (140k+ on a busy store)
 * and `all` holds only the rules, so a patch touches O(rules) entries and never
 * copies the id map. False means the view cannot absorb the change.
 */
function applyRuleViewChange(view: RuleMemoriesView, change: RuleViewChange): boolean {
  const { added, access } = change;
  if (added !== undefined) {
    // The index-built view holds only the rules plus their source memories. A
    // new rule whose source memory is not in `byId` would verify as
    // `source-memory-missing` (0.35) and drop out of results, so refuse the
    // patch and let the caller evict/rebuild from the projection instead.
    const sourceId = added.frontmatter.sourceMemoryId;
    if (
      isRuleMemoriesViewCandidate(added) &&
      sourceId !== undefined &&
      sourceId.length > 0 &&
      sourceId !== added.frontmatter.id &&
      !view.byId.has(sourceId)
    ) {
      return false;
    }
  }
  if (change.removedPath !== undefined) {
    const removedPath = change.removedPath;
    // `byId` holds every memory, not only the rules: reverse-look the removed
    // path up by id so a deleted non-rule (or archived rule) cannot linger as
    // a resolvable source.
    for (const [id, memory] of view.byId) {
      if (memory.path === removedPath) view.byId.delete(id);
    }
    view.all = view.all.filter((memory) => memory.path !== removedPath);
  }
  if (added !== undefined) {
    // A frontmatter rewrite can re-key the record id in place: drop every other
    // id at the same path so the view cannot resolve the previous record
    // (whether or not that record was a live rule in `all`).
    for (const [id, memory] of view.byId) {
      if (memory.path === added.path && id !== added.frontmatter.id) view.byId.delete(id);
    }
    view.byId.set(added.frontmatter.id, added);
    // A changed memory replaces the previous object for the same path/id.
    view.all = view.all.filter(
      (memory) => memory.path !== added.path && memory.frontmatter.id !== added.frontmatter.id,
    );
    if (isRuleMemoriesViewCandidate(added)) view.all.push(added);
  }
  if (access !== undefined) {
    for (const [id, memory] of view.byId) view.byId.set(id, withFlushedAccess(memory, access));
    view.all = view.all.map((memory) => withFlushedAccess(memory, access));
  }
  return true;
}

// QMD search result cache — short-lived (60s TTL) to avoid stale results
// while reducing redundant daemon calls for repeated/similar queries.
interface QmdCacheEntry {
  results: unknown[];
  cachedAt: number;
}
const QMD_CACHE_TTL_MS = 60_000;
const qmdSearchCache = new Map<string, QmdCacheEntry>();

const qmdSearchCacheRecallTtl = new AsyncLocalStorage<number>();

export async function runInQmdSearchCacheRecallScope<T>(
  ttlMs: number,
  run: () => Promise<T>,
): Promise<T> {
  const ttl = Number.isFinite(ttlMs)
    ? Math.max(QMD_CACHE_TTL_MS, Math.floor(ttlMs))
    : QMD_CACHE_TTL_MS;
  return qmdSearchCacheRecallTtl.run(ttl, run);
}

export function getCachedQmdSearch(cacheKey: string): unknown[] | null {
  const entry = qmdSearchCache.get(cacheKey);
  if (!entry) return null;
  const ttl = qmdSearchCacheRecallTtl.getStore() ?? QMD_CACHE_TTL_MS;
  // A concurrent recall can still use an entry that is too old for this recall.
  if (Date.now() - entry.cachedAt > ttl) return null;
  return entry.results;
}

export function setCachedQmdSearch(cacheKey: string, results: unknown[]): void {
  qmdSearchCache.delete(cacheKey);
  qmdSearchCache.set(cacheKey, { results, cachedAt: Date.now() });
  if (qmdSearchCache.size > 200) {
    const oldest = qmdSearchCache.keys().next();
    if (!oldest.done) qmdSearchCache.delete(oldest.value);
  }
}

/**
 * Mutation scopes (issue #1904). A cache layer declares (via `evictOn`) which
 * of these mutation kinds evict it, so the invalidation chokepoint can clear
 * only the layers a given write actually affects instead of nuking every
 * layer on every write (the permanently-cold-cache regression #1904 fixes).
 */
export type MemoryMutationScope =
  | "memory-create" // a new memory doc added; no existing doc's recall-visibility changes
  | "memory-mutate" // existing doc changed/moved/removed/status-changed (update, supersede,
  //   archive, invalidate, frontmatter, cold-tier change, bulk delete)
  | "entity-write" // an entity file changed
  | "secure-key-change"; // encryption key rotated; everything is now unreadable → evict all

/**
 * Cache-layer registry (issue #1535).
 *
 * EVERY process-level cache that can serve memory-derived content is
 * enumerated here, and the single invalidation chokepoint
 * (`invalidateAllForDir`) iterates this list. Adding a new cache layer to
 * this module (or qmd-recall-cache.ts) REQUIRES registering it here —
 * otherwise mutations will never invalidate it (the exact bug this registry
 * exists to prevent) and the enumerate-all-layers fitness test in
 * tests/cache-invalidation-coherence.test.ts fails.
 */
export interface MemoryCacheLayer {
  /** Stable identifier used by tests and diagnostics. */
  readonly name: string;
  /** "dir" layers evict only entries for the given baseDir. "global" layers
   *  are fully cleared on any mutation: their keys embed queries, namespaces,
   *  and strategies rather than a storage dir, so a per-dir selective clear
   *  is not possible without recording the dir in each entry. Full clear is
   *  the simple-and-correct choice — these caches are re-warmable
   *  (issue #1535, implementation guide option (b)). */
  readonly scope: "dir" | "global";
  /** Which mutation scopes evict this layer (issue #1904). A `memory-create`
   *  only refreshes the full-memory-list views (hot + derived episode/rule); a
   *  `memory-mutate`/`entity-write`/`secure-key-change` evicts every layer whose
   *  content it can affect. Adding a layer REQUIRES declaring this. */
  readonly evictOn: Partial<Record<MemoryMutationScope, true>>;
  /** Evict entries for baseDir ("dir" scope) or everything ("global" scope). */
  readonly invalidateForDir: (baseDir: string) => void;
  /** Evict every entry across all dirs. */
  readonly clearAll: () => void;
  /** True when the layer still holds entries for baseDir ("dir" scope) or
   *  any entries at all ("global" scope). */
  readonly hasEntriesFor: (baseDir: string) => boolean;
}

/** One memory file as it was parsed, with the stamp of the file version it came from. */
export interface ReusableRead {
  stamp: string;
  memory: MemoryFile;
  /** When the file was last really read. */
  readAtMs: number;
}

const reusableReadsByDir = new Map<string, { keyId: string; files: Map<string, ReusableRead> }>();

/**
 * Files read for the rule and procedure views, by path. Nothing here may be
 * served without a fresh stat of the file: use `readMemoryUnlessUnchanged`.
 */
export function reusableReadsFor(baseDir: string, keyId: string): Map<string, ReusableRead> {
  const entry = reusableReadsByDir.get(baseDir);
  if (entry?.keyId === keyId) return entry.files;
  const files = new Map<string, ReusableRead>();
  reusableReadsByDir.set(baseDir, { keyId, files });
  return files;
}

export const ALL_CACHE_LAYERS: readonly MemoryCacheLayer[] = [
  {
    name: "hot-memories",
    scope: "dir",
    evictOn: { "memory-create": true, "memory-mutate": true, "secure-key-change": true },
    invalidateForDir: (baseDir) => void hotCacheByDir.delete(baseDir),
    clearAll: () => hotCacheByDir.clear(),
    // A retired entry is never served, only checked file by file for reuse.
    hasEntriesFor: (baseDir) => (hotCacheByDir.get(baseDir)?.version ?? 0) !== 0,
  },
  {
    name: "archive-memories",
    scope: "dir",
    evictOn: { "memory-mutate": true, "secure-key-change": true },
    invalidateForDir: (baseDir) => void archiveCacheByDir.delete(baseDir),
    clearAll: () => archiveCacheByDir.clear(),
    hasEntriesFor: (baseDir) => archiveCacheByDir.has(baseDir),
  },
  {
    name: "entities",
    scope: "dir",
    evictOn: { "entity-write": true, "secure-key-change": true },
    invalidateForDir: (baseDir) => invalidateCachedEntities(baseDir),
    clearAll: () => entityCacheByDir.clear(),
    hasEntriesFor: (baseDir) => {
      const prefix = entityCacheKeyPrefix(baseDir);
      for (const key of entityCacheByDir.keys()) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },
  },
  {
    name: "derived-episode-map",
    scope: "dir",
    evictOn: { "memory-create": true, "memory-mutate": true, "secure-key-change": true },
    invalidateForDir: (baseDir) => void episodeMapByDir.delete(baseDir),
    clearAll: () => episodeMapByDir.clear(),
    hasEntriesFor: (baseDir) => episodeMapByDir.has(baseDir),
  },
  {
    name: "derived-rule-memories",
    scope: "dir",
    evictOn: { "memory-create": true, "memory-mutate": true, "secure-key-change": true },
    invalidateForDir: (baseDir) => void ruleMemoriesByDir.delete(baseDir),
    clearAll: () => {
      ruleMemoriesByDir.clear();
      forgetRuleViewChanges();
    },
    hasEntriesFor: (baseDir) => ruleMemoriesByDir.has(baseDir),
  },
  {
    name: "reusable-reads",
    scope: "dir",
    // Each file is checked before use, so a write does not have to evict the others.
    evictOn: { "secure-key-change": true },
    invalidateForDir: (baseDir) => void reusableReadsByDir.delete(baseDir),
    clearAll: () => reusableReadsByDir.clear(),
    hasEntriesFor: (baseDir) => (reusableReadsByDir.get(baseDir)?.files.size ?? 0) > 0,
  },
  {
    name: "fact-hash-index-offer",
    scope: "dir",
    evictOn: { "memory-create": true, "memory-mutate": true, "secure-key-change": true },
    invalidateForDir: withdrawFactHashIndex,
    clearAll: withdrawAllFactHashIndexes,
    hasEntriesFor: isFactHashIndexOffered,
  },
  {
    name: "qmd-search",
    scope: "global",
    evictOn: { "memory-mutate": true, "entity-write": true, "secure-key-change": true },
    invalidateForDir: () => qmdSearchCache.clear(),
    clearAll: () => qmdSearchCache.clear(),
    hasEntriesFor: () => qmdSearchCache.size > 0,
  },
  {
    // Content-keyed token sets for the direct-answer eligibility gate: a key is
    // the searchable text itself, so an entry can never go stale and mutations
    // evict it only for retention, not correctness. It holds plaintext memory
    // text, so locking MUST clear it (secure-key-change → forgetAllForDir);
    // between locks LRU bounds retention (limit in direct-answer.ts).
    name: "searchable-token-sets",
    scope: "global",
    evictOn: { "memory-mutate": true, "secure-key-change": true },
    invalidateForDir: () => clearSearchableTokenCache(),
    clearAll: () => clearSearchableTokenCache(),
    hasEntriesFor: () => hasSearchableTokenCacheEntries(),
  },
  {
    name: "qmd-recall",
    scope: "global",
    evictOn: { "memory-mutate": true, "entity-write": true, "secure-key-change": true },
    invalidateForDir: () => clearQmdRecallCache(),
    clearAll: () => clearQmdRecallCache(),
    hasEntriesFor: () => qmdRecallCacheSize() > 0,
  },
];

/**
 * The single invalidation chokepoint (issue #1535, rule 37).
 *
 * Every memory/entity mutation path must route through this function —
 * storage.ts calls it from its internal invalidation funnels
 * (invalidateAllMemoriesCache / invalidateColdMemoriesCache /
 * bumpMemoryStatusVersion / setSecureStoreKey). Nothing may clear an
 * individual layer ad hoc: partial clears are how the stale-recall bug
 * happened (qmdRecallCache was never invalidated on mutations, so recall
 * served pre-edit bundles for the remainder of its fresh/stale TTL window).
 */
export function invalidateAllForDir(baseDir: string): void {
  for (const layer of ALL_CACHE_LAYERS) {
    layer.invalidateForDir(baseDir);
  }
}

/**
 * {@link invalidateAllForDir}, and also keep a read that is running from bringing
 * the memories back. For a changed encryption key and a purge, after which the
 * text must not stay in this process.
 */
export function forgetAllForDir(baseDir: string): void {
  invalidateAllForDir(baseDir);
  // The recorded writes hold the text of the memories they added.
  forgetRuleViewChanges(baseDir);
  forgetEntityFiles(baseDir);
  countRelease(baseDir);
}

/**
 * Scope-aware invalidation chokepoint (issue #1904). Evicts only the layers
 * whose `evictOn` includes `scope`, so the highest-frequency write
 * (`memory-create`, fired continuously by extraction) stops nuking the QMD
 * result caches and the version-keyed entity cache it cannot affect. This is
 * the single scoped entry point — like `invalidateAllForDir`, it iterates the
 * `ALL_CACHE_LAYERS` registry rather than clearing any layer ad hoc, so the
 * single-chokepoint invariant (#1535) holds: a new layer only participates by
 * declaring `evictOn`.
 */
export function invalidateForScope(baseDir: string, scope: MemoryMutationScope): void {
  for (const layer of ALL_CACHE_LAYERS) {
    if (layer.evictOn[scope]) layer.invalidateForDir(baseDir);
  }
}

/**
 * Companion to {@link invalidateForScope} for the single-file write fast path
 * (issue #1902 + #1904): it patches the hot-memories entry in place and
 * re-keys it, so this evicts every OTHER layer the scope would clear but leaves
 * hot-memories alone. A `memory-create` thus evicts only the derived
 * episode/rule views (hot patched, QMD/entities/archive kept warm), which is
 * the whole point of #1904 — a create must not evict the QMD result caches.
 */
export function invalidateForScopeExceptHot(
  baseDir: string,
  scope: MemoryMutationScope,
  /** Layers the write path patched + re-keyed itself (issue #15477): kept warm
   *  instead of evicted. `derived-rule-memories` is patched in place by the
   *  single-file write fast path once the write reported the parsed memory. */
  keepLayers?: readonly string[],
): void {
  for (const layer of ALL_CACHE_LAYERS) {
    if (layer.name === "hot-memories") continue;
    if (keepLayers?.includes(layer.name)) continue;
    if (layer.evictOn[scope]) layer.invalidateForDir(baseDir);
  }
}

/**
 * Invalidate every cache layer for `baseDir` EXCEPT the hot-memories layer
 * (issue #1902). Single-file write paths use this instead of
 * `invalidateAllForDir` because they patch the hot-memories entry in place
 * (via `updateCacheOnWrite`/`updateCacheOnDelete`) and re-key it to the bumped
 * version — so dropping it here would defeat the whole warm-cache fast path.
 * The derived episode/rule views and the global QMD caches are cheap to
 * rebuild and are not patched, so they are still evicted here. Every other
 * layer remains reachable for the wholesale `invalidateAllForDir` /
 * `clearMemoryCache` chokepoint used by bulk/ambiguous mutations.
 */
export function invalidateDerivedAndGlobalForDir(
  baseDir: string,
  /** Layers the write path patched + re-keyed itself (issue #15477). */
  keepLayers?: readonly string[],
): void {
  // Preserve the layers a single-file write intentionally keeps warm (issue
  // #1902, Codex Medium): hot-memories is patched + re-keyed in place; the
  // entities layer is keyed on memory-status, which plain create/content writes
  // deliberately do NOT bump (so entity retrieval stays warm); and the
  // archive-memories layer is version-keyed on the archive tier, untouched by a
  // hot-tier write. The reusable reads are checked against their file on every
  // use. Evict ONLY the derived (episode/rule) and global (QMD) views.
  for (const layer of ALL_CACHE_LAYERS) {
    if (
      layer.name === "hot-memories" ||
      layer.name === "reusable-reads" ||
      layer.name === "entities" ||
      layer.name === "archive-memories"
    ) {
      continue;
    }
    if (keepLayers?.includes(layer.name)) continue;
    layer.invalidateForDir(baseDir);
  }
}

/** Path (resolved) to the access fields a flush just wrote for that memory. */
export type FlushedAccess = ReadonlyMap<string, { accessCount: number; lastAccessed: string }>;

export function withFlushedAccess(memory: MemoryFile, flushed: FlushedAccess): MemoryFile {
  const access = flushed.get(path.resolve(memory.path));
  return access ? { ...memory, frontmatter: { ...memory.frontmatter, ...access } } : memory;
}

/**
 * The layers a flush of access counts must not evict. A recall's search rows are
 * cached before ranking, and ranking reads access counts from the memory files,
 * so the QMD layers hold nothing the flush changes. The derived views hold the
 * flushed memories, so they are patched and moved to the new corpus version.
 * `rekey` is null when another writer may have changed the corpus too; the
 * derived views are then left to be evicted.
 */
export function layersKeptAfterAccessFlush(
  baseDir: string,
  flushed: FlushedAccess,
  rekey: { from: number; to: number; keyId: string } | null,
): string[] {
  const kept = ["qmd-search", "qmd-recall"];
  if (!rekey) return kept;
  const isCurrent = (entry: DerivedCacheEntry<unknown> | undefined): boolean =>
    entry?.version === rekey.from && entry.keyId === rekey.keyId;
  const episodes = episodeMapByDir.get(baseDir);
  if (episodes && isCurrent(episodes)) {
    for (const [id, memory] of episodes.data) episodes.data.set(id, withFlushedAccess(memory, flushed));
    episodes.version = rekey.to;
    kept.push("derived-episode-map");
  }
  expectRuleViewChange(baseDir, rekey.to, rekey.keyId);
  settleRuleViewChange(baseDir, rekey.to, { access: flushed });
  if (advanceRuleView(baseDir, rekey.to) !== false) kept.push(DERIVED_RULE_MEMORIES_LAYER);
  return kept;
}


export function clearMemoryCache(baseDir?: string): void {
  if (baseDir) {
    invalidateAllForDir(baseDir);
    return;
  }
  for (const layer of ALL_CACHE_LAYERS) {
    layer.clearAll();
  }
  clearEntityFiles();
  hotCacheReadStats.validatedHits = 0;
  hotCacheReadStats.fullScans = 0;
  entityCacheStats.hits = 0;
  entityCacheStats.rebuilds = 0;
}

/**
 * Clear ONLY the two global QMD result caches (qmd-search + qmd-recall), leaving
 * every dir-scoped layer (hot/archive/entities/derived) untouched. Called after
 * a successful QMD maintenance update+embed (#1904, Codex): a newly-persisted
 * fact becomes searchable at that moment, so any cached pre-index recall/search
 * bundle is now stale and must not be served. This lets the create path keep the
 * QMD caches warm during index lag (perf win) while guaranteeing invalidation
 * the moment the fact is actually indexed — no extended stale window.
 */
export function clearQmdResultCaches(): void {
  qmdSearchCache.clear();
  clearQmdRecallCache();
}

export function getMemoryCacheStats(baseDir: string): {
  hotSize: number;
  archiveSize: number;
  hotVersion: number | null;
  archiveVersion: number | null;
} {
  const hot = hotCacheByDir.get(baseDir);
  const archive = archiveCacheByDir.get(baseDir);
  return {
    hotSize: hot?.memories.size ?? 0,
    archiveSize: archive?.memories.size ?? 0,
    hotVersion: hot?.version ?? null,
    archiveVersion: archive?.version ?? null,
  };
}
