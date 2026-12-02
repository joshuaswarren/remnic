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
  hotCacheKeyId(): string;
  hotCacheTtlMs(): number;
  getMemoryCorpusVersion(): number;
  collectActiveMemoryPaths(options?: { abortSignal?: AbortSignal }): Promise<string[]>;
}

/**
 * COS-825: per-file stat snapshot for the hot-memories cache, taken after a
 * full corpus read. Batched so 100k+ stats never block the loop; a file that
 * cannot be stated is omitted, which makes later validation miss (full
 * re-read) instead of passing falsely.
 */
export async function collectMemoryStatsSnapshot(memories: readonly MemoryFile[]): Promise<HotCacheStatsSnapshot> {
  const stats: HotCacheStatsSnapshot = new Map();
  const BATCH = 200;
  for (let i = 0; i < memories.length; i += BATCH) {
    await Promise.all(memories.slice(i, i + BATCH).map(async (memory) => {
      try {
        const st = await stat(memory.path);
        stats.set(memory.path, { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Omit: validation fails closed for entries with incomplete snapshots.
      }
    }));
  }
  return stats;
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

/**
 * Publish a freshly scanned corpus with its stat snapshot. Called only after
 * a real disk scan, so it counts one. The #1902 publish guards (version and
 * key identity unchanged through the scan) are the caller's.
 */
export async function publishHotMemoriesWithStats(
  host: Pick<HotCacheHost, "dir" | "hotCacheTtlMs">,
  memories: MemoryFile[],
  version: number,
  keyId: string,
): Promise<void> {
  hotCacheReadStats.fullScans++;
  setCachedMemories(
    host.dir,
    memories,
    version,
    keyId,
    host.hotCacheTtlMs(),
    await collectMemoryStatsSnapshot(memories),
  );
}
