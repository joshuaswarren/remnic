import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { isScanForgotten } from "../hot-cache-retention.js";
import {
  getCachedMemories,
  getHotCacheEntry,
  hotCacheReadStats,
  keepOvertakenScan,
  promoteHotCacheVersion,
  setCachedMemories,
  type HotCacheStatEntry,
  type HotCacheStatsSnapshot,
} from "../memory-cache.js";
import type { MemoryFile } from "../types.js";
import { hasSettled } from "../unchanged-memory-reads.js";

/**
 * The slice of StorageManager the hot-cache read path needs. Structural, so
 * test doubles and Object.create prototypes keep working (#1526 playbook).
 */
export interface HotCacheHost {
  /** Public alias of the storage root. */
  dir: string;
  isHotCacheEnabled(): boolean;
  hotCacheKeyId(): string;
  hotCacheTtlMs(): number;
  getMemoryCorpusVersion(): number;
  collectActiveMemoryPaths(options?: { abortSignal?: AbortSignal }): Promise<string[]>;
}

/**
 * COS-825: per-file stat snapshot for the hot-memories cache. The snapshot is
 * captured by the scan itself (stat before and after each file's read), so a
 * peer write that straddled a read omits that file and validation later
 * misses — a snapshot can only vouch bytes actually read. Fail closed; an edit that
 * preserves size and mtime is outside what file metadata can observe.
 */

/**
 * COS-825: publish a freshly scanned corpus with its scan-collected stat
 * snapshot. Counts one disk scan. The #1902 publish guards (version and key
 * identity unchanged through the scan) live here: a scan that a write overtook
 * is never published as current, only kept for reuse
 * ({@link keepOvertakenScan}), the keyId guard prevents
 * publishing this key's decrypted corpus under a since-changed identity
 * (#1902 Codex Medium), and a cancelled scan never reaches this at all — the
 * checkpoints throw — so a partial corpus is never published.
 */
export async function publishCorpusAfterScan(
  host: HotCacheHost,
  memories: MemoryFile[],
  version: number,
  keyId: string,
  snapshot?: HotCacheStatsSnapshot,
  reuseLoadedAt?: number,
): Promise<void> {
  hotCacheReadStats.fullScans++;
  if (!host.isHotCacheEnabled() || host.hotCacheKeyId() !== keyId) return;
  if (snapshot && isScanForgotten(host.dir, snapshot)) return;
  const currentVersion = host.getMemoryCorpusVersion();
  if (currentVersion !== version) {
    if (snapshot) {
      keepOvertakenScan(host.dir, memories, currentVersion, keyId, host.hotCacheTtlMs(), snapshot, reuseLoadedAt);
    }
    return;
  }
  setCachedMemories(host.dir, memories, version, keyId, host.hotCacheTtlMs(), snapshot, reuseLoadedAt);
}

/**
 * COS-825: read one memory file for a snapshot-bearing scan. Stats before and
 * after the read: only a read that no write straddled yields a stat entry for
 * the caller to record — a straddled write or a vanished file yields null, so
 * a snapshot can only vouch bytes actually read. The entry is recorded by the
 * CALLER after parsing succeeds, so malformed files never enter a snapshot.
 */
export async function readWithStableStat(
  fullPath: string,
  snapshot: HotCacheStatsSnapshot | undefined,
  read: () => Promise<string>,
): Promise<{ raw: string; stat: HotCacheStatEntry } | null> {
  if (!snapshot) return { raw: await read(), stat: { mtimeMs: 0, size: 0 } };
  // One retry when a write straddled the read: the retried read pairs fresh
  // content with a fresh stat, so the file stays in the corpus instead of
  // being dropped from recall until the next full scan. A second straddle
  // skips the file entirely — fail closed (COS-825 review round 4).
  for (let attempt = 0; attempt < 2; attempt++) {
    let before: Stats;
    try {
      before = await stat(fullPath);
    } catch {
      return null;
    }
    const settled = hasSettled(before, Date.now());
    const raw = await read();
    try {
      const { mtimeMs, size, ino, ctimeMs } = await stat(fullPath);
      if (mtimeMs === before.mtimeMs && size === before.size) {
        const sameVersion = settled && ino === before.ino && ctimeMs === before.ctimeMs;
        return { raw, stat: sameVersion ? { mtimeMs, size, ino, ctimeMs } : { mtimeMs, size } };
      }
    } catch {
      // The file vanished after a successful read: skip it entirely so
      // validation misses instead of promoting.
      return null;
    }
  }
  return null;
}

/**
 * COS-825 follow-up: the previous stamped entry a full scan may reuse from.
 * `loadedAt` is republished when records are reused so the entry's age still
 * measures its oldest real read (one real re-read still happens per TTL), and
 * `reused` counts reused records so the caller knows the scan was not a full
 * re-parse.
 */
export interface HotCacheReuseSource {
  memories: ReadonlyMap<string, MemoryFile>;
  stats: HotCacheStatsSnapshot;
  loadedAt: number;
  reused: number;
}

/**
 * COS-825 follow-up: during a full scan, a record whose file still matches the
 * stat stamp under which its bytes were originally read (straddle-free, same
 * proof validation uses) is reused instead of re-read and re-parsed — the
 * unchanged corpus keeps ONE resident copy across re-scans instead of a second.
 * Two stats bracket the decision, mirroring readWithStableStat's straddle
 * discipline. Returns null whenever freshness cannot be proven; the caller
 * then reads the file normally.
 */
export async function reuseUnchangedMemory(
  fullPath: string,
  reuse: HotCacheReuseSource,
  snapshot: HotCacheStatsSnapshot,
): Promise<MemoryFile | null> {
  const stamp = reuse.stats.get(fullPath);
  if (!stamp) return null;
  const cached = reuse.memories.get(fullPath);
  if (!cached) return null;
  try {
    const first = await stat(fullPath);
    if (first.mtimeMs !== stamp.mtimeMs || first.size !== stamp.size) return null;
    const second = await stat(fullPath);
    if (second.mtimeMs !== stamp.mtimeMs || second.size !== stamp.size) return null;
    // The stamp of the read the record came from, not of these stats: `ino` and `ctimeMs` are not compared here.
    snapshot.set(fullPath, stamp);
    reuse.reused += 1;
    return cached;
  } catch {
    return null;
  }
}

/**
 * COS-825: serve readAllMemories from the hot cache; null means the caller
 * must scan disk. The fast path is the version-keyed hit (#1902). On a
 * version mismatch this process's own writes have usually patched the entry
 * in place, and peer sentinel bumps (other daemons, CLI runs, converge sync)
 * leave the disk unchanged — so the entry is validated against its per-file
 * stat snapshot and promoted instead of re-reading the corpus. Any provable
 * disk change (out-of-band edit, delete, add), or an inability to prove
 * freshness (missing snapshot, unreadable file), returns null.
 */
export async function serveHotMemoriesValidated(host: HotCacheHost, abortSignal?: AbortSignal): Promise<MemoryFile[] | null> {
  if (!host.isHotCacheEnabled()) return null;
  const keyId = host.hotCacheKeyId();
  const cached = getCachedMemories(host.dir, host.getMemoryCorpusVersion(), keyId, host.hotCacheTtlMs());
  if (cached !== null) return cached;
  const entry = getHotCacheEntry(host.dir, keyId);
  if (!entry) return null;
  // The TTL is the recovery bound for edits that preserve size and mtime: an
  // expired entry is never validated, it forces the full scan that re-arms a
  // fresh snapshot (COS-825 review round 4).
  const ttlMs = host.hotCacheTtlMs();
  if (ttlMs > 0 && Date.now() - entry.loadedAt > ttlMs) return null;
  // A peer write during this walk must not be promoted over: capture the
  // version now and refuse promotion if it moved (the caller's scan path
  // handles the changed corpus instead).
  const versionAtStart = host.getMemoryCorpusVersion();
  let paths: string[];
  try {
    paths = await host.collectActiveMemoryPaths({ abortSignal });
  } catch {
    return null;
  }
  if (paths.length !== entry.memories.size) return null;
  const pathSet = new Set(paths);
  for (const cachedPath of pathSet) {
    const snap = entry.stats.get(cachedPath);
    if (!snap) return null;
    try {
      const st = await stat(cachedPath);
      if (st.mtimeMs !== snap.mtimeMs || st.size !== snap.size) return null;
    } catch {
      return null;
    }
  }
  if (host.getMemoryCorpusVersion() !== versionAtStart) return null;
  return promoteHotCacheVersion(host.dir, versionAtStart, keyId, entry);
}

