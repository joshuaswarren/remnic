import { listJsonFileStats, readJsonFile } from "./json-store.js";
import type { TrustZoneRecordEntry, validateTrustZoneRecord } from "./trust-zones.js";

/**
 * Per-record-file read cache for the zone walk. searchTrustZoneRecords and
 * listTrustZoneRecords used to read + JSON.parse + validate every record file
 * on every call — a recall that fires the trust-zone section pays the whole
 * store's parse cost each time. A record file is immutable once written
 * (recordTrustZoneRecord creates with 'wx' and never edits in place), so the
 * census signature `dev:ino:size:mtime:ctime` (the listJsonFileStats fields,
 * same convention as the projection read pool) vouches the cached outcome:
 * same signature, same bytes — read, parse, and validate are skipped. The
 * cache is bounded: past 4096 entries each walk evicts least-recently-used
 * keys, so an arbitrarily large or multi-store workload cannot grow it without
 * limit.
 */
interface TrustZoneEntryCacheItem {
  signature: string;
  outcome: { ok: true; entry: TrustZoneRecordEntry } | { ok: false; error: string };
}

const TRUST_ZONE_ENTRY_CACHE_MAX_ENTRIES = 4096;
const trustZoneEntryCache = new Map<string, TrustZoneEntryCacheItem>();
let trustZoneEntryCacheLimit = TRUST_ZONE_ENTRY_CACHE_MAX_ENTRIES;
let trustZoneEntryReadObserverForTest: (() => void) | null = null;

/** @internal Test seam: the entry cache bound and its keys in least-recently-used-first order. */
export interface TrustZoneEntryCacheSnapshot {
  limit: number;
  keys: string[];
}

/** @internal Test seam: forget every cached record outcome. */
export function __resetTrustZoneEntryCacheForTest(): void {
  trustZoneEntryCache.clear();
}

/** @internal Test seam: snapshot the entry cache bound and LRU key order. */
export function __trustZoneEntryCacheSnapshotForTest(): TrustZoneEntryCacheSnapshot {
  return { limit: trustZoneEntryCacheLimit, keys: [...trustZoneEntryCache.keys()] };
}

/** @internal Test seam: override the entry cache bound; call the result to restore it. */
export function __setTrustZoneEntryCacheLimitForTest(limit: number): () => void {
  const previous = trustZoneEntryCacheLimit;
  trustZoneEntryCacheLimit = limit;
  return () => {
    trustZoneEntryCacheLimit = previous;
  };
}

/** @internal Test seam: observe each record file actually read (cache misses only). */
export function __setTrustZoneEntryReadObserverForTest(observer: (() => void) | null): () => void {
  const previous = trustZoneEntryReadObserverForTest;
  trustZoneEntryReadObserverForTest = observer;
  return () => {
    trustZoneEntryReadObserverForTest = previous;
  };
}

// Map iteration order is insertion order; delete-then-set moves a key to the
// most-recently-used end so the prune below evicts true LRU keys. Hits refresh
// recency and overwrites re-insert at the MRU end.
function writeTrustZoneEntryCache(filePath: string, item: TrustZoneEntryCacheItem): void {
  trustZoneEntryCache.delete(filePath);
  trustZoneEntryCache.set(filePath, item);
}

// Enforces the cap after a walk. Entries for files this walk did not see
// (deleted stores, other memoryDirs) are evicted in least-recently-used order
// first, then live entries in the same order, until the map fits the bound.
// Eviction costs only a future cache miss — the next walk re-reads the file —
// so no walk result depends on what was evicted.
function pruneTrustZoneEntryCache(liveFiles: ReadonlySet<string>): void {
  let over = trustZoneEntryCache.size - trustZoneEntryCacheLimit;
  if (over <= 0) return;
  for (const key of [...trustZoneEntryCache.keys()]) {
    if (over <= 0) return;
    if (liveFiles.has(key)) continue;
    trustZoneEntryCache.delete(key);
    over -= 1;
  }
  for (const key of [...trustZoneEntryCache.keys()]) {
    if (over <= 0) return;
    trustZoneEntryCache.delete(key);
    over -= 1;
  }
}

/**
 * Cached entries are shared by reference across calls, so they are frozen on
 * insert: a caller mutating a returned record throws in strict mode instead of
 * silently contaminating every later walk that serves the same entry. The
 * validator rebuilds a record field by field, so freezing the record's
 * containers and the record itself covers every nested value a caller reaches.
 */
function freezeTrustZoneRecordEntry(entry: TrustZoneRecordEntry): TrustZoneRecordEntry {
  const { record } = entry;
  Object.freeze(record.provenance);
  if (record.entityRefs !== undefined) Object.freeze(record.entityRefs);
  if (record.tags !== undefined) Object.freeze(record.tags);
  if (record.metadata !== undefined) Object.freeze(record.metadata);
  Object.freeze(record);
  Object.freeze(entry);
  return entry;
}

/**
 * Walk the zones directory once and return the validated entries, reusing the
 * cached outcome whenever a record file's census signature is unchanged.
 */
export async function readCachedTrustZoneRecordEntries(options: {
  zonesDir: string;
  validate: typeof validateTrustZoneRecord;
}): Promise<{
  files: string[];
  entries: TrustZoneRecordEntry[];
  invalidRecords: Array<{ path: string; error: string }>;
}> {
  // Same walk and same sorted order as listJsonFiles, with the per-file census
  // stat carried along; a missing zone dir still reads as an empty store. Files
  // whose stat fails are retained so they keep their read-failure diagnostics
  // instead of silently dropping out of the census.
  const statFailedPaths: string[] = [];
  const stats = await listJsonFileStats(options.zonesDir, {
    allowMissingDirectory: true,
    onStatFailure: (filePath) => statFailedPaths.push(filePath),
  }).catch(() => []);
  const statByPath = new Map(stats.map((stat) => [stat.filePath, stat]));
  const files = [...statByPath.keys(), ...statFailedPaths].sort();
  const entries: TrustZoneRecordEntry[] = [];
  const invalidRecords: Array<{ path: string; error: string }> = [];
  for (const filePath of files) {
    const stat = statByPath.get(filePath);
    const signature = stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
    if (signature !== null) {
      const cached = trustZoneEntryCache.get(filePath);
      if (cached && cached.signature === signature) {
        writeTrustZoneEntryCache(filePath, cached);
        if (cached.outcome.ok) entries.push(cached.outcome.entry);
        else invalidRecords.push({ path: filePath, error: cached.outcome.error });
        continue;
      }
    }
    let raw: unknown;
    try {
      trustZoneEntryReadObserverForTest?.();
      raw = await readJsonFile(filePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      invalidRecords.push({ path: filePath, error: message });
      // Cache only deterministic content failures: malformed JSON parses the
      // same way for the same signature. Transient I/O failures stay uncached
      // so the next walk retries the read instead of hiding a valid record.
      if (signature !== null && error instanceof SyntaxError) {
        writeTrustZoneEntryCache(filePath, { signature, outcome: { ok: false, error: message } });
      }
      continue;
    }
    try {
      const entry: TrustZoneRecordEntry = { filePath, record: options.validate(raw) };
      if (signature !== null) {
        freezeTrustZoneRecordEntry(entry);
        writeTrustZoneEntryCache(filePath, { signature, outcome: { ok: true, entry } });
      }
      entries.push(entry);
    } catch (error) {
      // Validation failures are deterministic for the same bytes, so the
      // signature may vouch for the cached error outcome.
      const message = error instanceof Error ? error.message : String(error);
      invalidRecords.push({ path: filePath, error: message });
      if (signature !== null) {
        writeTrustZoneEntryCache(filePath, { signature, outcome: { ok: false, error: message } });
      }
    }
  }
  pruneTrustZoneEntryCache(new Set(files));
  return { files, entries, invalidRecords };
}
