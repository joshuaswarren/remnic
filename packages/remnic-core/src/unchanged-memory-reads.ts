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

/** True when the file last changed long enough before the read for its times to tell the next change apart. */
export function hadSettled({ mtimeMs, ctimeMs }: Pick<Stats, "mtimeMs" | "ctimeMs">, readAtMs: number): boolean {
  return readAtMs - Math.max(mtimeMs, ctimeMs) >= SETTLE_MS;
}

/** The files kept for this store, or null when the hot-memories cache or its reuse is switched off. */
function keptReads(storage: UnchangedReadStorage): Map<string, ReusableRead> | null {
  if (!storage.isHotCacheEnabled() || !isHotReuseAllowed(storage.dir)) return null;
  return reusableReadsFor(storage.dir, storage.hotCacheKeyId());
}

/**
 * What the last corpus scan read from this file. After a restart the scan has read every rule and procedure
 * before the first view of them is built, and reading them all again slowed the first recall (#4066).
 */
function scannedRead(storage: UnchangedReadStorage, filePath: string): ReusableRead | undefined {
  const entry = getHotCacheEntry(storage.dir, storage.hotCacheKeyId());
  const memory = entry?.memories.get(filePath);
  const stamp = entry?.stats.get(filePath);
  if (!memory || !stamp?.settledRead) return undefined;
  const { readAtMs } = stamp.settledRead;
  return { stamp: stampOf({ ...stamp, ...stamp.settledRead }), memory, readAtMs };
}

/**
 * The memory kept for this file if `current`, a stat the caller has just taken,
 * shows the version it came from. Null when the file must be read. As a safety
 * net for file systems without reliable times and inodes, a file is read again
 * once per `hotMemoriesCacheTtlMs`.
 */
export function keptMemory(storage: UnchangedReadStorage, filePath: string, current: Stats): ReusableRead | null {
  const files = keptReads(storage);
  if (files === null) return null;
  const stamp = stampOf(current);
  const ttlMs = storage.hotCacheTtlMs();
  const isCurrent = (read: ReusableRead | undefined): read is ReusableRead =>
    read !== undefined && read.stamp === stamp && (ttlMs === 0 || Date.now() - read.readAtMs < ttlMs);
  const kept = files.get(filePath);
  if (isCurrent(kept)) return kept;
  const scanned = scannedRead(storage, filePath);
  return isCurrent(scanned) ? scanned : null;
}

/** The memory read from this file earlier, or null when the file must be read. */
export async function unchangedMemory(storage: UnchangedReadStorage, filePath: string): Promise<MemoryFile | null> {
  if (keptReads(storage) === null) return null;
  const current = await stat(filePath).catch(() => null);
  return current === null ? null : (keptMemory(storage, filePath, current)?.memory ?? null);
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
  if (kept === null || memory === null || !hadSettled(before, Date.now())) return memory;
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
