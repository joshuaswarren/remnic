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
    return statSync(path.join(memoryDir, "state", CORPUS_MEMBERSHIP_VERSION_SENTINEL)).size + failedAppends;
  } catch {
    return (fallbackVersionByDir.get(memoryDir) ?? 0) + failedAppends;
  }
}

export function bumpCorpusMembershipVersion(memoryDir: string): void {
  const filePath = path.join(memoryDir, "state", CORPUS_MEMBERSHIP_VERSION_SENTINEL);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, "x");
    fallbackVersionByDir.set(memoryDir, statSync(filePath).size);
  } catch {
    failedAppendCountByDir.set(memoryDir, (failedAppendCountByDir.get(memoryDir) ?? 0) + 1);
  }
}
