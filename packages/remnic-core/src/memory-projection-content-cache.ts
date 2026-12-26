/**
 * mtime-verified lowercase file-content cache for projection browse.
 *
 * The query branch of `readProjectedMemoryBrowse` resolves every
 * `memory_current` row whose projected fields (preview, category, entity,
 * tags) miss the term to a file on disk and `readFileSync`s it — so a
 * browse-with-query pays one synchronous disk read per candidate row, and
 * offset pagination re-scans the same corpus on every page. The content a
 * file maps to only changes when the file does, so this module caches the
 * lowercased body per absolute path keyed on `(dev, ino, ctimeNs, mtimeNs,
 * size)`: a stat is a few microseconds, a read plus `toLowerCase` is not.
 *
 * Correctness: a hit requires the live stat to match on filesystem
 * identity (dev+ino), change time, mtime, and size. `(mtimeNs, size)`
 * alone is not an identity — a same-length replacement preserving
 * timestamps (a restore, or `utimes` before rename) would serve the old
 * body. `ctimeNs` cannot be forged by `utimes`, and a rename-over
 * replacement always lands under a different inode. A file rewritten
 * between stat and read is stored under the pre-read stat, so the next
 * lookup re-stats, misses, and re-reads — the entry can never stay stale
 * across calls.
 *
 * The cache is module-level: keys are absolute paths, so multiple memory
 * roots never collide. Eviction is LRU under an entry cap and a byte cap.
 */

import fs from "node:fs";

const MAX_ENTRIES = 2048;
const MAX_BYTES = 32 * 1024 * 1024;

interface CachedLowercasedFile {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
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
  let dev: bigint;
  let ino: bigint;
  let ctimeNs: bigint;
  let mtimeNs: bigint;
  let size: number;
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    dev = stat.dev;
    ino = stat.ino;
    ctimeNs = stat.ctimeNs;
    mtimeNs = stat.mtimeNs;
    size = Number(stat.size);
  } catch {
    return null;
  }

  const hit = lowercasedFiles.get(filePath);
  if (
    hit &&
    hit.dev === dev &&
    hit.ino === ino &&
    hit.ctimeNs === ctimeNs &&
    hit.mtimeNs === mtimeNs &&
    hit.size === size
  ) {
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
  lowercasedFiles.set(filePath, { dev, ino, ctimeNs, mtimeNs, size, bytes, lower });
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
