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
import { readProjectionBuildId } from "../memory-projection-stamp.js";
import { type BetterSqlite3Database, displayErrorDetail, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { throwIfProjectionRebuildAborted } from "./projection-rebuild-abort.js";

/** How long a copy waits for other connections in all, and between two tries. */
export const projectionPublishTiming = { waitMs: 30_000, retryMs: 50 };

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

/** One try. False when another connection was in the way and nothing was published. */
async function tryPublish(stagedPath: string, livePath: string, signal: AbortSignal | undefined): Promise<boolean> {
  let live: BetterSqlite3Database | undefined;
  let staged: BetterSqlite3Database | undefined;
  try {
    staged = openBetterSqlite3(stagedPath, { readonly: true, fileMustExist: true });
    // Creates the file when there is none. SQLite removes side files that a deleted database left behind.
    live = openBetterSqlite3(livePath, { timeout: 0 });
    try {
      // In WAL mode readers and the publish do not wait for each other. SQLite cannot change the page size there.
      const samePageSize = live.pragma("page_size", { simple: true }) === staged.pragma("page_size", { simple: true });
      live.pragma(`journal_mode = ${samePageSize ? "WAL" : "DELETE"}`);
    } catch (err) {
      if (!damagedSchema.safeParse(err).success) throw err;
      log.warn(`memory projection: the live file is damaged and is emptied for the rebuilt one: ${displayErrorDetail(err)}`);
      // Emptied and not replaced, for the reason at the top. SQLite takes an empty file for a new database.
      // In the same turn as the check, so that nothing in this process can repair it in between.
      truncateSync(livePath);
      return false;
    }
    await copyDatabase(staged, livePath, signal);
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
 */
export async function publishProjection(stagedPath: string, livePath: string, signal?: AbortSignal): Promise<void> {
  // Writing through a link would change a file outside the store. The link itself goes, as it did under a rename.
  if (lstatSync(livePath, { throwIfNoEntry: false })?.isSymbolicLink()) await rm(livePath);
  await untilUnlocked("publish the rebuilt one", signal, () => tryPublish(stagedPath, livePath, signal));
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
