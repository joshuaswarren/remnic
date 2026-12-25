import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { log } from "../logger.js";
import { isErrnoCode } from "../utils/errno.js";
import { displayErrorDetail } from "../runtime/better-sqlite.js";

/**
 * `toBackupStamp` names, with a number after them for a further backup from the same second.
 * Anything else in the folder was put there by someone else and stays.
 */
const STAMP_FOLDER = /^\d{8}T\d{6}Z(-\d+)?$/;

/**
 * Keep the newest `keep` stamp folders of one backup kind and remove the older ones.
 * `current` is the backup that was just written; it stays even if the clock went back.
 *
 * Only for backups of data that can be rebuilt, such as the memory projection. Never
 * for the lifecycle ledger: an old ledger can hold history that exists nowhere else.
 *
 * A `backupRoot` that is a symlink is left alone: it can lead to backups of another kind.
 *
 * A failure is logged, not thrown: the rebuild it follows has already succeeded.
 */
export async function pruneStampedBackups(backupRoot: string, keep: number, current?: string): Promise<number> {
  let removed = 0;
  try {
    if (!(await lstat(backupRoot)).isDirectory()) return 0;
    const stamps = (await readdir(backupRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && STAMP_FOLDER.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const currentStamp = current === undefined ? undefined : path.relative(backupRoot, current).split(path.sep)[0];
    for (const stamp of stamps.slice(0, Math.max(0, stamps.length - keep))) {
      if (stamp === currentStamp) continue;
      await rm(path.join(backupRoot, stamp), { recursive: true, force: true });
      removed += 1;
    }
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) log.warn(`backup cleanup failed: ${displayErrorDetail(err)}`);
  }
  return removed;
}

/** The projection can be rebuilt from the memory files, so a few old copies are enough to compare or roll back. */
const PROJECTION_BACKUPS_KEPT = 5;

export function projectionBackupRoot(memoryDir: string): string {
  return path.join(memoryDir, "archive", "memory-projection");
}

/** Every projection rebuild copies the whole old index. Without a limit those copies filled a disk. */
export function pruneProjectionBackups(memoryDir: string, current?: string): Promise<number> {
  return pruneStampedBackups(projectionBackupRoot(memoryDir), PROJECTION_BACKUPS_KEPT, current);
}
