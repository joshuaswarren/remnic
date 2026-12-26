/**
 * mtime-verified lowercase file-content cache for projection browse.
 *
 * The query branch of `readProjectedMemoryBrowse` resolves every
 * `memory_current` row whose projected fields (preview, category, entity,
 * tags) miss the term to a file on disk and `readFileSync`s it — so a
 * browse-with-query pays one synchronous disk read per candidate row, and
 * offset pagination re-scans the same corpus on every page. The content a
 * file maps to only changes when the file does, so this module caches the
 * lowercased body per absolute path keyed on `(mtimeNs, size)`: a stat is
 * a few microseconds, a read plus `toLowerCase` is not.
 *
 * Correctness: a hit requires BOTH the nanosecond mtime and the size to
 * match the live stat. A file rewritten between stat and read is stored
 * under the pre-read mtime, so the next lookup re-stats, misses, and
 * re-reads — the entry can never stay stale across calls.
 *
 * The cache is module-level: keys are absolute paths, so multiple memory
 * roots never collide. Eviction is LRU under an entry cap and a byte cap.
 */

import fs from "node:fs";

const MAX_ENTRIES = 2048;
const MAX_BYTES = 32 * 1024 * 1024;

interface CachedLowercasedFile {
  mtimeNs: bigint;
  size: number;
  /** `lower.length` * 2 — UTF-16 budget approximation. */
  bytes: number;
  lower: string;
}

const lowercasedFiles = new Map<string, CachedLowercasedFile>();
let totalBytes = 0;
let diskReads = 0;

/**
 * Lowercased contents of `filePath`, or null when the file cannot be
 * statted/read — the same failure verdict the previous inline
 * `try { readFileSync } catch` produced.
 */
export function lowercasedMemoryFileContent(filePath: string): string | null {
  let mtimeNs: bigint;
  let size: number;
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    mtimeNs = stat.mtimeNs;
    size = Number(stat.size);
  } catch {
    return null;
  }

  const hit = lowercasedFiles.get(filePath);
  if (hit && hit.mtimeNs === mtimeNs && hit.size === size) {
    // LRU touch: Map preserves insertion order, so reinsert as newest.
    lowercasedFiles.delete(filePath);
    lowercasedFiles.set(filePath, hit);
    return hit.lower;
  }

  let lower: string;
  try {
    lower = fs.readFileSync(filePath, "utf-8").toLowerCase();
    diskReads += 1;
  } catch {
    return null;
  }

  if (hit) {
    totalBytes -= hit.bytes;
    lowercasedFiles.delete(filePath);
  }
  const bytes = lower.length * 2;
  lowercasedFiles.set(filePath, { mtimeNs, size, bytes, lower });
  totalBytes += bytes;
  while (lowercasedFiles.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
    const oldest = lowercasedFiles.keys().next();
    if (oldest.done) break;
    const evicted = lowercasedFiles.get(oldest.value);
    if (evicted) totalBytes -= evicted.bytes;
    lowercasedFiles.delete(oldest.value);
  }
  return lower;
}

/** Test hook: drop every cached body. */
export function clearLowercasedFileCache(): void {
  lowercasedFiles.clear();
  totalBytes = 0;
  diskReads = 0;
}

/** Test hook: how many real disk reads the cache has done since clear. */
export function lowercasedFileCacheStats() {
  return { entries: lowercasedFiles.size, diskReads };
}
