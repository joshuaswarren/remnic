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
import { existsSync, lstatSync, statSync, truncateSync } from "node:fs";
import { copyFile, mkdir, rmdir, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { log } from "../logger.js";
import { readProjectionBuildId } from "../memory-projection-stamp.js";
import { type BetterSqlite3Database, displayErrorDetail, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { type HeldFileLockController, withHeldFileLock } from "../utils/serialize-mutations.js";
import { throwIfProjectionRebuildAborted } from "./projection-rebuild-abort.js";

/** How long a rebuild waits for another one, and a copy for other connections; and the wait between two tries. */
export const projectionPublishTiming = { waitMs: 30_000, retryMs: 50 };

/** Shorter than the wait, so that a rebuild gets past the lock of one that died. */
const PUBLISH_LOCK_STALE_MS = 10_000;

/** Pages per event-loop turn: 4 MB at the default page size. */
const PAGES_PER_STEP = 1000;
const CHECKPOINT_TRIES = 10;

/** Another connection is in the way. A later try can succeed. */
const lockedSchema = z.object({ code: z.string().regex(/^SQLITE_(BUSY|LOCKED)/) });
/** No connection can read a file like this, in any process. */
const damagedSchema = z.object({ code: z.string().regex(/^SQLITE_(NOTADB|CORRUPT)/) });

/** Run `attempt` until it says true. Waits between the tries without holding the event loop. */
async function untilUnlocked(what: string, signal: AbortSignal | undefined, attempt: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + projectionPublishTiming.waitMs;
  for (;;) {
    await throwIfProjectionRebuildAborted(signal);
    if (await attempt()) return;
    if (performance.now() >= deadline) {
      throw new Error(
        `memory projection: could not ${what}, the database stayed locked for ` +
          `${projectionPublishTiming.waitMs / 1000} s; the projection from before stays in use`,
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
 */
async function copyDatabase(source: BetterSqlite3Database, targetPath: string, signal: AbortSignal | undefined): Promise<void> {
  // Without an open read, SQLite starts the copy again each time somebody writes to the source.
  source.exec("BEGIN");
  source.prepare("SELECT count(*) FROM sqlite_master").get();
  await source.backup(targetPath, {
    progress: () => {
      signal?.throwIfAborted();
      return PAGES_PER_STEP;
    },
  });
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

/** One try, by the holder of `lock`. False when another connection was in the way and nothing was published. */
async function tryPublish(
  stagedPath: string,
  livePath: string,
  lock: HeldFileLockController,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  let live: BetterSqlite3Database | undefined;
  let staged: BetterSqlite3Database | undefined;
  try {
    staged = openBetterSqlite3(stagedPath, { readonly: true, fileMustExist: true });
    // Creates the file when there is none. SQLite removes side files that a deleted database left behind.
    live = openBetterSqlite3(livePath, { timeout: 0 });
    // A stale-broken lock can have a new holder by now: that one publishes its own build, not ours.
    if (!(await lock.refresh())) return false;
    try {
      // In WAL mode readers and the publish do not wait for each other. SQLite cannot change the page size there.
      const samePageSize = live.pragma("page_size", { simple: true }) === staged.pragma("page_size", { simple: true });
      live.pragma(`journal_mode = ${samePageSize ? "WAL" : "DELETE"}`);
    } catch (err) {
      if (!damagedSchema.safeParse(err).success) throw err;
      // Only a publish can repair the file, and only the holder of the lock publishes. So it is still damaged,
      // unless the lock was lost: then somebody else may have repaired it, and the next try looks again.
      if (!(await lock.refresh())) return false;
      log.warn(`memory projection: the live file is damaged and is emptied for the rebuilt one: ${displayErrorDetail(err)}`);
      // Emptied and not replaced, for the reason at the top. SQLite takes an empty file for a new database.
      truncateSync(livePath);
      return false;
    }
    // The copy rewrites the live file: the ownership must be fresh when it starts, so the window in
    // which a peer can judge our lock stale and take over is the copy itself, and a peer that did
    // take over mid-copy publishes instead of us. The build id check below still catches a copy of
    // a staged build somebody superseded while it was in flight.
    if (!(await lock.refresh())) return false;
    await copyDatabase(staged, livePath, signal);
    if (readProjectionBuildId(live) !== readProjectionBuildId(staged)) return false;
    if (!(await lock.refresh())) return false;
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
 */
export async function publishProjection(stagedPath: string, livePath: string, signal?: AbortSignal): Promise<void> {
  const { waitMs } = projectionPublishTiming;
  // Named like a side file of the database, so that offline sync leaves it out too.
  await withHeldFileLock(`${livePath}-publish.lock`, { staleMs: PUBLISH_LOCK_STALE_MS, maxWaitMs: waitMs }, async (acquired, lock) => {
    if (!acquired) {
      throw new Error(
        lock.failure === "timeout"
          ? `memory projection: another rebuild was still publishing after ${waitMs / 1000} s; this one is not published`
          : "memory projection: could not create the publish lock; the rebuilt projection is not published",
      );
    }
    // Writing through a link would change a file outside the store. The link itself goes, as it did under a rename.
    if (lstatSync(livePath, { throwIfNoEntry: false })?.isSymbolicLink()) await rm(livePath);
    await untilUnlocked("publish the rebuilt one", signal, () => tryPublish(stagedPath, livePath, lock, signal));
  });
}

/**
 * Copy the live projection to `backupPath`, with every commit up to now.
 * False when there is nothing to keep: no file, or an empty one.
 */
export async function backupLiveProjection(livePath: string, backupPath: string, signal?: AbortSignal): Promise<boolean> {
  if (!statSync(livePath, { throwIfNoEntry: false })?.size) return false;
  await mkdir(path.dirname(backupPath), { recursive: true });
  await untilUnlocked("back up the old one", signal, async () => {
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
 * Back the live projection up to `<stamp folder>/state/<file>` and publish the
 * staged one. Returns `backupPath`, or undefined when there was nothing to keep.
 */
export async function backUpAndPublishProjection(
  stagedPath: string,
  livePath: string,
  backupPath: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (backupPath === undefined) {
    await publishProjection(stagedPath, livePath, signal);
    return undefined;
  }
  const stampFolder = path.dirname(path.dirname(backupPath));
  // A stamp is a whole second, so another rebuild can have a backup there already.
  const shared = existsSync(stampFolder);
  let kept = false;
  try {
    kept = await backupLiveProjection(livePath, backupPath, signal);
    await publishProjection(stagedPath, livePath, signal);
    return kept ? backupPath : undefined;
  } catch (err) {
    // The old projection is still in use, so a backup of it would only push out a real one.
    // It is also another rebuild's possible backup folder, so nothing recursive goes: only a
    // backup file this rebuild itself wrote (kept: a same-second rebuild's file is never ours
    // to remove), then the emptied dirs, dir by dir.
    if (!shared && kept) await rm(backupPath, { force: true });
    if (!shared) {
      await rmdir(path.dirname(backupPath)).catch(() => {});
      await rmdir(stampFolder).catch(() => {});
    }
    throw err;
  }
}
