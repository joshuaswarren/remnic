/**
 * Reads a memory file, or returns the memory parsed from it earlier when the
 * file has not changed since.
 *
 * Every write by another process makes recall rebuild its view of rules and
 * procedures. Hardly any of those files changed, but all of them were read and
 * parsed again while the recall waited.
 *
 * A read of the whole store counts as an earlier read too. After a restart the
 * server reads every memory once, and the start-up warm-up then read and parsed
 * hundreds of the same files a second time, next to the first recall.
 */
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { isHotReuseAllowed } from "./hot-cache-retention.js";
import { getHotCacheEntry, type ReusableRead, reusableReadsFor } from "./memory-cache.js";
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
function stampOf({ ino, size, mtimeMs, ctimeMs }: Pick<Stats, "ino" | "size" | "mtimeMs" | "ctimeMs">): string {
  return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
}

/** True when the file's last change is long enough before `nowMs` for its times to tell a later change apart. */
export function hasSettled({ mtimeMs, ctimeMs }: Pick<Stats, "mtimeMs" | "ctimeMs">, nowMs: number): boolean {
  return nowMs - Math.max(mtimeMs, ctimeMs) >= SETTLE_MS;
}

/** The files kept for this store, or null when the hot-memories cache or its reuse is switched off. */
function keptReads(storage: UnchangedReadStorage): Map<string, ReusableRead> | null {
  if (!storage.isHotCacheEnabled() || !isHotReuseAllowed(storage.dir)) return null;
  return reusableReadsFor(storage.dir, storage.hotCacheKeyId());
}

/** What the last read of the whole store made of this file, unless its stamp cannot prove which version that was. */
function corpusRead(storage: UnchangedReadStorage, filePath: string): ReusableRead | null {
  const corpus = getHotCacheEntry(storage.dir, storage.hotCacheKeyId());
  const memory = corpus?.memories.get(filePath);
  const read = corpus?.stats.get(filePath);
  if (!corpus || !memory || read?.ino === undefined || read.ctimeMs === undefined) return null;
  return { stamp: stampOf({ ...read, ino: read.ino, ctimeMs: read.ctimeMs }), memory, readAtMs: corpus.loadedAt };
}

/**
 * The memory kept for this file if `current`, a stat the caller has just taken,
 * shows the version it came from. Null when the file must be read. As a safety
 * net for file systems without reliable times and inodes, a file is read again
 * once per `hotMemoriesCacheTtlMs`.
 */
export function keptMemory(storage: UnchangedReadStorage, filePath: string, current: Stats): ReusableRead | null {
  const kept = keptReads(storage);
  if (kept === null) return null;
  const stamp = stampOf(current);
  const ttlMs = storage.hotCacheTtlMs();
  for (const earlier of [kept.get(filePath), corpusRead(storage, filePath)]) {
    if (earlier?.stamp === stamp && (ttlMs === 0 || Date.now() - earlier.readAtMs < ttlMs)) return earlier;
  }
  return null;
}

/** For each path the memory that needs no read, or null. Never reads a file, only checks it. */
export async function keptMemories(
  storage: UnchangedReadStorage,
  filePaths: readonly string[],
): Promise<Array<MemoryFile | null>> {
  if (keptReads(storage) === null) return filePaths.map(() => null);
  return Promise.all(
    filePaths.map(async (filePath) => {
      const current = await stat(filePath).catch(() => null);
      return current && (keptMemory(storage, filePath, current)?.memory ?? null);
    }),
  );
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
  if (kept === null || memory === null || !hasSettled(before, Date.now())) return memory;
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
