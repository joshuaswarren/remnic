/**
 * Corpus-membership version sentinel for projected path caches (issue #1995
 * sibling of archive-mutation-version.ts — kept out of storage.ts for the
 * god-file line ratchet).
 *
 * `state/.corpus-membership-version.log` only grows when the set of memory
 * FILE PATHS changes: a file is created, removed, or moved to another path.
 * Content edits, status changes and access-metadata writes leave it alone.
 *
 * The harmonic source path cache keys on this version instead of the corpus
 * content sentinel (memory-corpus-version.ts bumps on every write), so cached
 * misses survive steady write traffic and are revalidated only when a new file
 * could actually fill one.
 */
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";

const CORPUS_MEMBERSHIP_VERSION_SENTINEL = ".corpus-membership-version.log";
const fallbackVersionByDir = new Map<string, number>();
// Appends that failed (e.g. a read-only sentinel) must still invalidate cached
// misses. They are counted here and added to the stat size so a stat-able but
// unwritable sentinel cannot hide them, and they stay counted after a later
// append succeeds so the version never goes backwards.
const failedAppendCountByDir = new Map<string, number>();

export function getCorpusMembershipVersion(memoryDir: string): number {
  const failedAppends = failedAppendCountByDir.get(memoryDir) ?? 0;
  try {
    const size = statSync(path.join(memoryDir, "state", CORPUS_MEMBERSHIP_VERSION_SENTINEL)).size;
    // Remember what this process observed so a later stat error (EACCES/EIO on an
    // existing sentinel) falls back to the last observed size, not to zero.
    fallbackVersionByDir.set(memoryDir, Math.max(size, fallbackVersionByDir.get(memoryDir) ?? 0));
    return size + failedAppends;
  } catch {
    return (fallbackVersionByDir.get(memoryDir) ?? 0) + failedAppends;
  }
}

/**
 * Cache key for the membership version. A process whose sentinel appends failed
 * carries a process-local increment no peer can see; the `local:` prefix keeps
 * that epoch from colliding with the durable disk version a peer may publish,
 * and the pid keeps it from colliding with another process's local epoch.
 */
export function getCorpusMembershipVersionKey(memoryDir: string): string {
  const version = getCorpusMembershipVersion(memoryDir);
  return (failedAppendCountByDir.get(memoryDir) ?? 0) > 0 ? `local:${process.pid}:${version}` : String(version);
}

export function bumpCorpusMembershipVersion(memoryDir: string): void {
  const filePath = path.join(memoryDir, "state", CORPUS_MEMBERSHIP_VERSION_SENTINEL);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, "x");
    const size = statSync(filePath).size;
    fallbackVersionByDir.set(memoryDir, Math.max(size, fallbackVersionByDir.get(memoryDir) ?? 0));
  } catch {
    failedAppendCountByDir.set(memoryDir, (failedAppendCountByDir.get(memoryDir) ?? 0) + 1);
  }
}
