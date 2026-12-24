/**
 * Which records a read of the whole store gives, by identity. Two reads that give the very same records are
 * one read of the disk, served twice from the caches.
 */
import { servedHotMemories } from "../memory-cache.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";

type HotReadStorage = Pick<
  StorageManager,
  "dir" | "getMemoryCorpusVersion" | "hotCacheKeyId" | "hotCacheTtlMs" | "isHotCacheEnabled"
>;
type CorpusStorage = HotReadStorage & Pick<StorageManager, "readAllColdMemories" | "readAllMemories">;

/** What the caches serve for a read of the whole store, or null for a tier that would be read from disk. */
export interface ServedCorpus {
  hot: ReadonlyMap<string, MemoryFile> | null;
  cold: readonly MemoryFile[] | null;
}

/** The very records of one read. Weak, because they can be most of the memory of the process. */
export interface CorpusIdentity {
  hot: WeakRef<ReadonlyMap<string, MemoryFile>>;
  cold: WeakRef<readonly MemoryFile[]>;
}

/** What `readAllMemories` would serve from its cache now. */
export function servedHotRead(storage: HotReadStorage): ServedCorpus["hot"] {
  if (!storage.isHotCacheEnabled()) return null;
  return servedHotMemories(storage.dir, storage.getMemoryCorpusVersion(), storage.hotCacheKeyId(), storage.hotCacheTtlMs());
}

function isReadOf(memories: readonly MemoryFile[], served: ReadonlyMap<string, MemoryFile>): boolean {
  if (memories.length !== served.size) return false;
  let position = 0;
  for (const memory of served.values()) {
    if (memories[position] !== memory) return false;
    position += 1;
  }
  return true;
}

/**
 * Every hot and cold memory, and the identity of that read. The identity is null when the caches would not
 * serve the same records again, as after a write that overtook the read.
 */
export async function readIdentifiedCorpus(
  storage: CorpusStorage,
  servedCold: () => ServedCorpus["cold"],
): Promise<{ memories: MemoryFile[]; identity: CorpusIdentity | null }> {
  const hot = await storage.readAllMemories();
  // Now, not after the cold read: by then the cache can hold a newer read than this one.
  const served = servedHotRead(storage);
  const servedAgain = served !== null && isReadOf(hot, served);
  const cold = await storage.readAllColdMemories();
  const identity = servedAgain && servedCold() === cold ? { hot: new WeakRef(served), cold: new WeakRef(cold) } : null;
  return { memories: [...hot, ...cold], identity };
}
