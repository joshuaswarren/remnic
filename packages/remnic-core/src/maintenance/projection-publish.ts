/**
 * Put a rebuilt memory projection into use.
 *
 * The staged database is copied into the live file with SQLite's backup
 * function, as one transaction. The live file is never replaced. SQLite finds
 * `-wal` and `-shm` by name, so after a rename a connection that still has the
 * old file open uses the side files of the new one: its write is reported as
 * committed and damages the rebuilt database (#3978, #4021). With one file for
 * good, a connection that is open during a publish just sees the new content in
 * its next transaction.
 */
import { lstatSync, statSync, truncateSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { log } from "../logger.js";
import {
  type ProjectionRebuildStart,
  type ProjectionRowChange,
  applyProjectionRowChanges,
  isNewerProjectionLive,
  readProjectionRowChanges,
} from "../memory-projection-row-changes.js";
import { readProjectionBuildId } from "../memory-projection-stamp.js";
import { type BetterSqlite3Database, displayErrorDetail, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { isErrnoCode } from "../utils/errno.js";
import { throwIfProjectionRebuildAborted } from "./projection-rebuild-abort.js";

/** How long a rebuild waits for another one, and a copy for other connections; and the wait between two tries. */
export const projectionPublishTiming = { waitMs: 30_000, retryMs: 50 };

/** Pages per event-loop turn: 4 MB at the default page size. */
const PAGES_PER_STEP = 1000;
const CHECKPOINT_TRIES = 10;

/** Another connection is in the way. A later try can succeed. */
const lockedSchema = z.object({ code: z.string().regex(/^SQLITE_(BUSY|LOCKED)/) });
/** No connection can read a file like this, in any process. */
const damagedSchema = z.object({ code: z.string().regex(/^SQLITE_(NOTADB|CORRUPT)/) });

/**
 * Registered by the memory projection store: closes the read pool's idle
 * handles at once. A page-size-changing publish asks for it right before it
 * switches the live file out of WAL mode.
 */
let drainProjectionReadPool: (() => void) | undefined;

/** The read pool registers its drain here, so a publish can close idle handles before a journal switch. */
export function setProjectionReadPoolDrain(drain: (() => void) | undefined): void {
  drainProjectionReadPool = drain;
}

/** Run `attempt` until it says true. Waits between the tries without holding the event loop. `problem` is for the error. */
async function untilUnlocked(
  problem: string,
  signal: AbortSignal | undefined,
  attempt: () => boolean | Promise<boolean>
): Promise<void> {
  const deadline = performance.now() + projectionPublishTiming.waitMs;
  for (;;) {
    await throwIfProjectionRebuildAborted(signal);
    if (await attempt()) return;
    if (performance.now() >= deadline) {
      throw new Error(
        `memory projection: ${problem} for ${projectionPublishTiming.waitMs / 1000} s; ` +
          "the projection from before stays in use"
      );
    }
    await sleep(projectionPublishTiming.retryMs);
  }
}

/**
 * Copy all of `source` into the database at `targetPath`, in one transaction.
 *
 * That it resolves does not mean that it did: `backup` also resolves when the
 * target is locked, with 0 pages copied, and when a reader refuses the commit.
 *
 * `beforeFirstPage` runs with the write lock on the target held, so nobody else
 * can commit to it any more. It may write to `source`, which only this
 * connection may use then.
 */
async function copyDatabase(
  source: BetterSqlite3Database,
  targetPath: string,
  signal: AbortSignal | undefined,
  beforeFirstPage?: () => void
): Promise<void> {
  // Without an open read, SQLite starts the copy again each time somebody writes to the source.
  source.exec("BEGIN");
  source.prepare("SELECT count(*) FROM sqlite_master").get();
  let prepare = beforeFirstPage;
  await source.backup(targetPath, {
    // The first step of `backup` copies no page. It only takes the lock, and this is not called without it.
    progress: () => {
      signal?.throwIfAborted();
      if (prepare) {
        // A step fails while the source has an open transaction that wrote.
        source.exec("COMMIT");
        prepare();
        prepare = undefined;
      }
      return PAGES_PER_STEP;
    },
  });
}

/**
 * Bring the rows that changed in the live file since the rebuild began into the
 * staged one (#4026). Throws when a rebuild that started later is live already.
 */
function keepRowChanges(
  live: BetterSqlite3Database,
  staged: BetterSqlite3Database,
  start: ProjectionRebuildStart
): void {
  let newerIsLive = false;
  let changes: ProjectionRowChange[] = [];
  try {
    newerIsLive = isNewerProjectionLive(live, start);
    if (!newerIsLive) changes = readProjectionRowChanges(live, start);
  } catch (err) {
    if (lockedSchema.safeParse(err).success) throw err;
    // The publish is also what repairs a live file that cannot be read, so it goes on.
    log.warn(`memory projection: row changes made during the rebuild could not be read: ${displayErrorDetail(err)}`);
  }
  if (newerIsLive) {
    throw new Error("a newer rebuild of the memory projection is already in place, so this one was dropped");
  }
  applyProjectionRowChanges(staged, changes);
}

/**
 * Move the published pages from the `-wal` into the main file, while this is
 * still the rebuild's own time. Otherwise the next one-row update does it, on
 * the thread that serves requests. A reader can hold it up; then it is left.
 */
async function foldWal(live: BetterSqlite3Database): Promise<void> {
  for (let tries = 0; tries < CHECKPOINT_TRIES; tries += 1) {
    if (live.pragma("wal_checkpoint(TRUNCATE)", { simple: true }) === 0) return;
    await sleep(projectionPublishTiming.retryMs);
  }
}

/**
 * Run `publish` while no other rebuild publishes, in any process.
 *
 * The lock is SQLite's write lock on an empty database of its own. The system
 * keeps it for as long as this process lives, also when it stalls, and drops it
 * when the process dies. A lock file that goes by its age cannot tell those two
 * apart: a rebuild that stalls loses it, wakes up, and copies its older build
 * over the newer one.
 *
 * The file is not removed. Otherwise one process could hold the lock on the
 * removed file while another gets it on the next one.
 */
async function withPublishLock(
  livePath: string,
  signal: AbortSignal | undefined,
  publish: () => Promise<void>
): Promise<void> {
  // Named like a side file of the database, so that offline sync leaves it out too.
  const lock = openBetterSqlite3(`${livePath}-publish-lock`, { timeout: 0 });
  try {
    await untilUnlocked("could not publish the rebuilt one, another rebuild held the publish lock", signal, () => {
      try {
        lock.exec("BEGIN IMMEDIATE");
        return true;
      } catch (err) {
        if (lockedSchema.safeParse(err).success) return false;
        throw err;
      }
    });
    await publish();
  } finally {
    lock.close();
  }
}

/** One try, with the publish lock held. False when another connection was in the way and nothing was published. */
async function tryPublish(
  stagedPath: string,
  livePath: string,
  signal: AbortSignal | undefined,
  start: ProjectionRebuildStart | undefined
): Promise<boolean> {
  let live: BetterSqlite3Database | undefined;
  let staged: BetterSqlite3Database | undefined;
  try {
    const source = openBetterSqlite3(stagedPath, { readonly: start === undefined, fileMustExist: true });
    staged = source;
    // Creates the file when there is none. SQLite removes side files that a deleted database left behind.
    const target = openBetterSqlite3(livePath, { timeout: 0 });
    live = target;
    let samePageSize: boolean;
    try {
      // In WAL mode readers and the publish do not wait for each other. SQLite cannot change the page size there.
      samePageSize = live.pragma("page_size", { simple: true }) === staged.pragma("page_size", { simple: true });
      if (!samePageSize) {
        // Leaving WAL mode fails while any connection has the file open, an idle
        // one included. This runs on one event-loop turn: after the drain no read
        // of this process can open a pooled handle again before the switch.
        // An idle connection in ANOTHER process still refuses the switch; the
        // tries below land once it closes, and the pool's idle lifetime bounds
        // how long a process of ours keeps one open (#4197).
        drainProjectionReadPool?.();
      }
      live.pragma(`journal_mode = ${samePageSize ? "WAL" : "DELETE"}`);
    } catch (err) {
      if (!damagedSchema.safeParse(err).success) throw err;
      // Only a publish can repair the file, and no other rebuild publishes now. So it is still damaged.
      log.warn(
        `memory projection: the live file is damaged and is emptied for the rebuilt one: ${displayErrorDetail(err)}`
      );
      // Emptied and not replaced, for the reason at the top. SQLite takes an empty file for a new database.
      truncateSync(livePath);
      return false;
    }
    const keep = start && (() => keepRowChanges(target, source, start));
    // Out of WAL mode the lock of the copy keeps readers out too, so there the rows are read right before it.
    if (!samePageSize) keep?.();
    await copyDatabase(source, livePath, signal, samePageSize ? keep : undefined);
    if (readProjectionBuildId(live) !== readProjectionBuildId(staged)) return false;
    await foldWal(live);
    return true;
  } catch (err) {
    if (lockedSchema.safeParse(err).success) return false;
    throw err;
  } finally {
    staged?.close();
    live?.close();
  }
}

/**
 * Publish the database at `stagedPath` as the live projection. Readers keep the
 * content they started with until their transaction ends. A writer waits, or
 * gets `SQLITE_BUSY`, while the pages are copied. Rejects, with the live
 * projection unchanged, when it stays locked for the whole wait.
 *
 * One rebuild publishes at a time, across processes. Without that a rebuild
 * could take the build of another one for a sign that its own did not land, and
 * put its older rows back, or empty a damaged file that the other has repaired.
 *
 * With `start`, the rows that changed in the live projection since the rebuild
 * began are kept, and the result of a rebuild that started later is not replaced.
 */
export async function publishProjection(
  stagedPath: string,
  livePath: string,
  signal?: AbortSignal,
  start?: ProjectionRebuildStart
): Promise<void> {
  await withPublishLock(livePath, signal, async () => {
    // Writing through a link would change a file outside the store. The link itself goes, as it did under a rename.
    if (lstatSync(livePath, { throwIfNoEntry: false })?.isSymbolicLink()) await rm(livePath);
    await untilUnlocked("could not publish the rebuilt one, the database stayed locked", signal, () =>
      tryPublish(stagedPath, livePath, signal, start)
    );
  });
}

/**
 * Copy the live projection to `backupPath`, with every commit up to now.
 * False when there is nothing to keep: no file, or an empty one.
 */
export async function backupLiveProjection(
  livePath: string,
  backupPath: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (!statSync(livePath, { throwIfNoEntry: false })?.size) return false;
  await mkdir(path.dirname(backupPath), { recursive: true });
  await untilUnlocked("could not back up the old one, the database stayed locked", signal, async () => {
    let live: BetterSqlite3Database | undefined;
    try {
      live = openBetterSqlite3(livePath, { readonly: true, fileMustExist: true, timeout: 0 });
      // The read that starts the copy throws when the live file is locked, and nobody else has the target open.
      await copyDatabase(live, backupPath, signal);
    } catch (err) {
      if (lockedSchema.safeParse(err).success) return false;
      if (!damagedSchema.safeParse(err).success) throw err;
      await copyFile(livePath, backupPath);
      return true;
    } finally {
      live?.close();
    }
    // The copy still says WAL. Without that a backup is one file, also when it is only read.
    const backup = openBetterSqlite3(backupPath, { fileMustExist: true });
    try {
      backup.pragma("journal_mode = DELETE");
    } finally {
      backup.close();
    }
    return true;
  });
  return true;
}

/**
 * Make a folder that belongs to one backup, and return its path.
 *
 * A stamp is a whole second, so another rebuild can have the same one. `mkdir`
 * fails when the folder is there, so each of them gets its own: `-1` and so on
 * after the stamp.
 */
async function claimBackupFolder(stampFolder: string): Promise<string> {
  await mkdir(path.dirname(stampFolder), { recursive: true });
  for (let taken = 0; ; taken += 1) {
    const folder = taken === 0 ? stampFolder : `${stampFolder}-${taken}`;
    try {
      await mkdir(folder);
      return folder;
    } catch (err) {
      if (!isErrnoCode(err, "EEXIST")) throw err;
    }
  }
}

/**
 * Back the live projection up to `<stamp folder>/state/<file>` and publish the
 * staged one. Returns where the backup is, or undefined when there was nothing
 * to keep. It is not at `backupPath` when that stamp folder was taken.
 */
export async function backUpAndPublishProjection(
  stagedPath: string,
  livePath: string,
  backupPath: string | undefined,
  signal?: AbortSignal,
  start?: ProjectionRebuildStart
): Promise<string | undefined> {
  if (backupPath === undefined) {
    await publishProjection(stagedPath, livePath, signal, start);
    return undefined;
  }
  const stampFolder = path.dirname(path.dirname(backupPath));
  const folder = await claimBackupFolder(stampFolder);
  const ownPath = path.join(folder, path.relative(stampFolder, backupPath));
  let needed = false;
  try {
    const kept = await backupLiveProjection(livePath, ownPath, signal);
    await publishProjection(stagedPath, livePath, signal, start);
    needed = kept;
    return kept ? ownPath : undefined;
  } finally {
    // When it failed, the old projection is still in use, and a backup of it would only push out a real one.
    if (!needed) await rm(folder, { recursive: true, force: true });
  }
}
