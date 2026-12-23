/**
 * Reads a memory file, or returns the memory parsed from it earlier when the
 * file has not changed since.
 *
 * Every write by another process makes recall rebuild its view of rules and
 * procedures. Hardly any of those files changed, but all of them were read and
 * parsed again while the recall waited.
 */
import { stat } from "node:fs/promises";
import { isHotReuseAllowed } from "./hot-cache-retention.js";
import { reusableReadsFor } from "./memory-cache.js";
import type { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";

export type UnchangedReadStorage = Pick<
  StorageManager,
  "dir" | "hotCacheKeyId" | "isHotCacheEnabled" | "readMemoryByPath"
>;

/**
 * A file changed this recently is not kept. Clocks of file systems can be
 * coarse, so a second edit could leave the same times behind.
 */
const SETTLE_MS = 2_000;
const MAX_FILES_PER_STORE = 20_000;

/**
 * What identifies one version of a file. The change time is part of it because,
 * unlike the modification time, no program can set it back.
 */
async function fileStamp(filePath: string): Promise<{ stamp: string; changedAtMs: number } | null> {
  try {
    const { ino, size, mtimeMs, ctimeMs } = await stat(filePath);
    return { stamp: `${ino}:${size}:${mtimeMs}:${ctimeMs}`, changedAtMs: Math.max(mtimeMs, ctimeMs) };
  } catch {
    return null;
  }
}

/**
 * Same result as `storage.readMemoryByPath(filePath)`. The file is always
 * checked, so an edit by any process or editor is seen. With the hot-memories
 * cache off, or `scopedCacheInvalidationEnabled: false`, every call reads.
 */
export async function readMemoryUnlessUnchanged(
  storage: UnchangedReadStorage,
  filePath: string,
): Promise<MemoryFile | null> {
  if (!storage.isHotCacheEnabled() || !isHotReuseAllowed(storage.dir)) return storage.readMemoryByPath(filePath);
  // Taken before the read: when the encryption key changes meanwhile, this map
  // is dropped, and the memory goes with it.
  const kept = reusableReadsFor(storage.dir, storage.hotCacheKeyId());
  const before = await fileStamp(filePath);
  const earlier = kept.get(filePath);
  if (before !== null && earlier?.stamp === before.stamp) return earlier.memory;
  kept.delete(filePath);

  const memory = await storage.readMemoryByPath(filePath);
  if (memory === null || before === null || Date.now() - before.changedAtMs < SETTLE_MS) return memory;
  const after = await fileStamp(filePath);
  if (after?.stamp !== before.stamp) return memory;
  kept.set(filePath, { stamp: before.stamp, memory });
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_FILES_PER_STORE) break;
    kept.delete(oldest);
  }
  return memory;
}
