import { stat } from "node:fs/promises";
import {
  getCachedMemories,
  getHotCacheEntry,
  hotCacheReadStats,
  promoteHotCacheVersion,
  setCachedMemories,
  type HotCacheStatsSnapshot,
} from "../memory-cache.js";
import type { MemoryFile } from "../types.js";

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
 * misses — a snapshot can only vouch bytes actually read. Fail closed.
 */

/**
 * COS-825: publish a freshly scanned corpus with its scan-collected stat
 * snapshot. Counts one disk scan. The #1902 publish guards (version and key
 * identity unchanged through the scan) live here: the version guard prevents
 * clobbering a newer patched + re-keyed entry, the keyId guard prevents
 * publishing this key's decrypted corpus under a since-changed identity
 * (#1902 Codex Medium), and a cancelled scan never reaches this at all — the
 * checkpoints throw — so a partial corpus is never published.
 */
export async function publishCorpusAfterScan(
  host: HotCacheHost,
  memories: MemoryFile[],
  version: number,
  keyId: string,
  snapshot: HotCacheStatsSnapshot,
): Promise<void> {
  hotCacheReadStats.fullScans++;
  if (
    !host.isHotCacheEnabled() ||
    host.getMemoryCorpusVersion() !== version ||
    host.hotCacheKeyId() !== keyId
  ) {
    return;
  }
  setCachedMemories(host.dir, memories, version, keyId, host.hotCacheTtlMs(), snapshot);
}

/**
 * COS-825: read one memory file for a snapshot-bearing scan. Stats before and
 * after the read: only a read that no write straddled records a snapshot
 * entry — a straddled write or a vanished file returns null and the caller
 * skips the memory, so a snapshot can only vouch bytes actually read.
 */
export async function readWithStableStat(
  fullPath: string,
  snapshot: HotCacheStatsSnapshot | undefined,
  read: () => Promise<string>,
): Promise<string | null> {
  let before: { mtimeMs: number; size: number } | undefined;
  if (snapshot) {
    try {
      const st = await stat(fullPath);
      before = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }
  const raw = await read();
  if (!snapshot || !before) return raw;
  try {
    const st = await stat(fullPath);
    if (st.mtimeMs === before.mtimeMs && st.size === before.size) {
      snapshot.set(fullPath, before);
    }
  } catch {
    // The file vanished after a successful read: omit it from the snapshot so
    // validation misses instead of promoting.
  }
  return raw;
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
export async function serveHotMemoriesValidated(host: HotCacheHost): Promise<MemoryFile[] | null> {
  const keyId = host.hotCacheKeyId();
  const cached = getCachedMemories(host.dir, host.getMemoryCorpusVersion(), keyId, host.hotCacheTtlMs());
  if (cached !== null) return cached;
  const entry = getHotCacheEntry(host.dir, keyId);
  if (!entry) return null;
  let paths: string[];
  try {
    paths = await host.collectActiveMemoryPaths();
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
  return promoteHotCacheVersion(host.dir, host.getMemoryCorpusVersion(), keyId);
}

