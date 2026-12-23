/**
 * Reads a memory file, or returns the memory parsed from it earlier when the
 * file has not changed since.
 *
 * Every write by another process makes recall rebuild its view of rules and
 * procedures. Hardly any of those files changed, but all of them were read and
 * parsed again while the recall waited.
 */
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { isHotReuseAllowed } from "./hot-cache-retention.js";
import { type ReusableRead, reusableReadsFor } from "./memory-cache.js";
import type { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";

export type UnchangedReadStorage = Pick<
  StorageManager,
  "dir" | "hotCacheKeyId" | "hotCacheTtlMs" | "isHotCacheEnabled" | "readMemoryByPath"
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
function stampOf({ ino, size, mtimeMs, ctimeMs }: Stats): string {
  return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
}

/** The files kept for this store, or null when the hot-memories cache or its reuse is switched off. */
function keptReads(storage: UnchangedReadStorage): Map<string, ReusableRead> | null {
  if (!storage.isHotCacheEnabled() || !isHotReuseAllowed(storage.dir)) return null;
  return reusableReadsFor(storage.dir, storage.hotCacheKeyId());
}

/**
 * The memory kept for this file if `current`, a stat the caller has just taken,
 * shows the version it came from. Null when the file must be read. As a safety
 * net for file systems without reliable times and inodes, a file is read again
 * once per `hotMemoriesCacheTtlMs`.
 */
export function keptMemory(storage: UnchangedReadStorage, filePath: string, current: Stats): ReusableRead | null {
  const kept = keptReads(storage)?.get(filePath);
  if (!kept || kept.stamp !== stampOf(current)) return null;
  const ttlMs = storage.hotCacheTtlMs();
  return ttlMs === 0 || Date.now() - kept.readAtMs < ttlMs ? kept : null;
}

/** Read the file and keep the memory if no write overtook the read. `before` is a stat taken just before. */
export async function readAndKeepMemory(
  storage: UnchangedReadStorage,
  filePath: string,
  before: Stats,
): Promise<MemoryFile | null> {
  // Taken before the read: when the encryption key changes meanwhile, this map
  // is dropped, and the memory goes with it.
  const kept = keptReads(storage);
  kept?.delete(filePath);
  const readAtMs = Date.now();
  const memory = await storage.readMemoryByPath(filePath);
  if (kept === null || memory === null || Date.now() - Math.max(before.mtimeMs, before.ctimeMs) < SETTLE_MS) return memory;
  const stamp = stampOf(before);
  const after = await stat(filePath).catch(() => null);
  if (after === null || stampOf(after) !== stamp) return memory;
  kept.set(filePath, { stamp, memory, readAtMs });
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_FILES_PER_STORE) break;
    kept.delete(oldest);
  }
  return memory;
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
  if (keptReads(storage) === null) return storage.readMemoryByPath(filePath);
  const current = await stat(filePath).catch(() => null);
  if (current === null) return storage.readMemoryByPath(filePath);
  return keptMemory(storage, filePath, current)?.memory ?? readAndKeepMemory(storage, filePath, current);
}
