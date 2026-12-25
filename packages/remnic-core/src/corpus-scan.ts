/**
 * Corpus maintenance scans (the pure, read-only filesystem work the daemon
 * runs periodically).
 *
 * Three scans live here, all of them corpus-sized:
 *   - the recall-corpus path walk (hot + cold tiers);
 *   - the entity-entry fingerprint the canonical-id migration reads on every
 *     entity unlock;
 *   - the watermark's freshness stat over the newest hot partition.
 *
 * They are plain functions over plain inputs so the corpus-scan worker can run
 * them off the main event loop: `src/corpus-scan-worker.entry.ts` is bundled
 * into a plain-JavaScript worker entry (`src/corpus-scan-worker.entry.mjs`,
 * generated — see scripts/sync-corpus-scan-worker.mjs) and the host falls back
 * to these functions inline when a worker cannot start. One implementation,
 * two execution sites, identical results.
 */

import type { Dirent, Stats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isErrnoCode } from "./utils/errno.js";
import { isMacOsReplicationJunkBasename } from "./utils/macos-replication-junk.js";

/** An errno-carrying filesystem failure. */
export type ErrnoFailure = NodeJS.ErrnoException;

/**
 * A backend READ failure worth propagating from a strict (census) scan: an
 * errno-coded fs error that is NOT `ENOENT`. `ENOENT` (an absent dir) and
 * code-less rejections are expected and skipped; `EACCES`/`EIO`/… mean the
 * corpus is unreadable and a divergence census must fail loud rather than
 * silently publish a partial count (issue #2156 round-5). Non-strict (recall)
 * callers ignore this and degrade to a best-effort partial scan.
 */
export function isPropagatableReadError(error: ErrnoFailure): boolean {
  return error.code !== undefined && error.code !== "ENOENT";
}

/** The paths a bounded window read can consume: at most `limit`, corrections and other memories taking turns. */
export interface CorpusScanWindow {
  correctionsDir: string;
  limit: number;
}

export interface CorpusScanWalkOptions {
  /** Memory root the walk is contained in. */
  baseDir: string;
  /** Directories to walk (category roots, cold root, archive root). */
  startDirs: readonly string[];
  /** Strict mode: backend read failures propagate instead of being skipped. */
  propagateReadErrors?: boolean;
  /**
   * Allows the walk to stop early: it may then return only the newest `limit`
   * corrections and the newest `limit` other memories, which hold every path
   * the window can consume. The caller still orders them. `startDirs` must not
   * contain one another.
   */
  window?: CorpusScanWindow;
  /**
   * Cancellation check at every directory/entry boundary. The inline reader
   * passes the corpus-read abort check; the worker passes its cancel flag.
   */
  checkCancelled?(): void;
}

/**
 * Recursively collect `*.md` paths under `startDirs`. Paths only — no
 * frontmatter parse. Never throws for a missing root (an empty result), and
 * throws in strict mode when a backend read failure makes the corpus
 * unreadable.
 *
 * Containment is established once, not per file: the memory root is resolved
 * with a single `realpath`, every directory the walk enters is `lstat`ed (a
 * symlinked or non-directory entry is never followed), and the entry TYPE
 * comes from `readdir(withFileTypes)` — so a symlinked entry, file or
 * directory, is skipped without a per-entry `realpath`. Reads refuse
 * symlinked files at open time with `O_NOFOLLOW`, so a path swapped to a
 * symlink mid-scan is refused rather than followed.
 */
export async function collectContainedMarkdownPaths(options: CorpusScanWalkOptions): Promise<string[]> {
  const { baseDir, startDirs, propagateReadErrors = false, checkCancelled, window } = options;
  const filePaths: string[] = [];

  // Resolve the memory root once: a missing root is an empty corpus and an
  // unreadable root is a backend failure the strict census must surface.
  try {
    await realpath(baseDir);
  } catch (error) {
    // SAFETY: node:fs/promises rejects with an Error; the errno `code` is
    // optional on that type, so this adds no unchecked claim.
    const failure = error as ErrnoFailure;
    // ENOENT: a not-yet-created root ⇒ empty. Any other errno is a backend
    // read failure — propagate for strict census callers (never publish an
    // unreadable corpus as empty); non-strict (recall) callers degrade.
    if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
    return filePaths;
  }

  const readContainedDir = async (dir: string): Promise<ContainedDir> => {
    const contained: ContainedDir = { files: [], subdirs: [] };
    checkCancelled?.();
    // Directory-level guard, isolated from per-entry handling: skip symlinked
    // or non-directory category dirs. A failure here means the whole subtree
    // does not exist or escaped the store — fail closed by skipping it.
    let dirStat: Stats;
    try {
      dirStat = await lstat(dir);
    } catch (error) {
      // SAFETY: node:fs/promises rejects with an Error; `code` is optional.
      const failure = error as ErrnoFailure;
      // ENOENT (absent category dir) is expected; a backend read error
      // (EACCES/EIO/…) propagates in strict census mode.
      if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
      return contained;
    }
    if (dirStat.isSymbolicLink()) return contained; // never follow symlinks out of the store (both modes)
    if (!dirStat.isDirectory()) {
      // A category root that EXISTS but is not a directory (e.g. `facts/`
      // replaced by a regular file) is a layout/backend failure: a strict
      // census must not silently publish the remaining categories as healthy.
      // Non-strict (recall) stays best-effort and skips it (issue #2156 round-10).
      if (propagateReadErrors) {
        throw new Error(`corpus scan: expected a directory but found a non-directory at ${dir}`);
      }
      return contained;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      // SAFETY: node:fs/promises rejects with an Error; `code` is optional.
      const failure = error as ErrnoFailure;
      // A backend read error (EACCES …) propagates in strict census mode so a
      // partial subtree is not silently counted. ENOENT (vanished mid-scan)
      // and other non-propagatable failures skip the directory.
      if (propagateReadErrors && isPropagatableReadError(failure)) throw error;
      return contained;
    }

    for (const entry of entries) {
      // Outside the per-entry handling below, which deliberately swallows
      // non-propagatable errors — a cancellation must never be swallowed with
      // them (issue #2307).
      checkCancelled?.();
      // Never follow symlinked entries out of the store.
      if (entry.isSymbolicLink()) continue;
      if (isMacOsReplicationJunkBasename(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        contained.subdirs.push(fullPath);
      } else if (entry.name.endsWith(".md")) {
        contained.files.push(fullPath);
      }
    }
    return contained;
  };

  // A strict census has to see every directory, so it never takes the short walk.
  if (window && !propagateReadErrors && startDirs.includes(window.correctionsDir) && !pathOrderIgnoresSeparators) {
    const storeDir = path.dirname(window.correctionsDir);
    const others = startDirs.filter((dir) => dir !== window.correctionsDir);
    for (const dirs of [[window.correctionsDir], others]) {
      const candidates: string[] = [];
      for (const dir of dirs) await collectNewestInCategory(dir, storeDir, window.limit, readContainedDir, candidates);
      for (const file of newestMemories(candidates, storeDir, window.limit)) filePaths.push(file);
    }
  } else {
    for (const dir of startDirs) {
      await collectAllPaths(dir, readContainedDir, filePaths);
    }
  }
  // A signal that fired during the last directory read would otherwise return a
  // truncated path list as if it were the whole corpus (issue #2307 review).
  checkCancelled?.();
  return filePaths;
}

/** What one in-store directory holds: memory files and real subdirectories, as full paths. */
interface ContainedDir {
  files: string[];
  subdirs: string[];
}

type ReadDir = (dir: string) => Promise<ContainedDir>;

async function collectAllPaths(dir: string, readDir: ReadDir, into: string[]): Promise<void> {
  const { files, subdirs } = await readDir(dir);
  for (const file of files) into.push(file);
  // Recurse into real subdirectories regardless of any single poisoned entry
  // above, so valid nested in-store memories are never dropped.
  for (const subdir of subdirs) {
    await collectAllPaths(subdir, readDir, into);
  }
}

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;
/** The start of a memory's file name: its category, then its creation time in ms. */
const CREATED_IN_NAME = /^[a-z_]+-(\d{13})-/;

/** What orders a memory file by age: `<store>/<category dir>/<day>/<category>-<ms>-<random>.md`. */
interface DatedPath {
  path: string;
  /** Empty for a file that is not in a day directory. Such files count as the oldest. */
  day: string;
  createdMs: number;
}

function datePath(filePath: string, storeDir: string): DatedPath {
  const dayStart = filePath.indexOf(path.sep, storeDir.length + 1) + 1;
  const day = filePath.slice(dayStart, filePath.indexOf(path.sep, dayStart));
  if (dayStart === 0 || !DAY_DIR.test(day)) return { path: filePath, day: "", createdMs: 0 };
  const created = CREATED_IN_NAME.exec(path.basename(filePath));
  return { path: filePath, day, createdMs: created ? Number(created[1]) : 0 };
}

/**
 * Newest day first, then newest creation time. The category must not decide: `rules/` sorts after
 * `facts/`, so in path order every rule counts as newer than every fact (#4063).
 */
function newestFirst(left: DatedPath, right: DatedPath): number {
  if (left.day !== right.day) return left.day > right.day ? -1 : 1;
  return right.createdMs - left.createdMs || right.path.localeCompare(left.path);
}

/**
 * The newest `limit` of these memory files, newest first. Sorting every path of a 150k-file store
 * blocks the event loop for about half a second when the directory listing is unordered.
 */
export function newestMemories(
  filePaths: readonly string[],
  storeDir: string,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  let kept: DatedPath[] = [];
  let last: DatedPath | undefined;
  for (const filePath of filePaths) {
    const memory = datePath(filePath, storeDir);
    if (last !== undefined && newestFirst(memory, last) > 0) continue;
    kept.push(memory);
    if (kept.length >= limit * 2) {
      kept = kept.sort(newestFirst).slice(0, limit);
      last = kept[limit - 1];
    }
  }
  return kept.sort(newestFirst).slice(0, limit).map((memory) => memory.path);
}

/** Every file of one category that can be among its newest `limit`. Opens day directories only until there are enough. */
async function collectNewestInCategory(
  categoryDir: string,
  storeDir: string,
  limit: number,
  readDir: ReadDir,
  into: string[],
): Promise<void> {
  const { files, subdirs } = await readDir(categoryDir);
  const isDay = (dir: string) => DAY_DIR.test(path.basename(dir));
  const found: string[] = [];
  for (const day of subdirs.filter(isDay).sort().reverse()) {
    if (found.length >= limit) break;
    await collectAllPaths(day, readDir, found);
  }
  if (found.length < limit) {
    const undated = { files, subdirs: subdirs.filter((dir) => !isDay(dir)) };
    for (const file of await collectNewestPaths(undated, limit - found.length, readDir)) found.push(file);
  }
  for (const file of newestMemories(found, storeDir, limit)) into.push(file);
}

const letterOrder = new Intl.Collator(undefined, { sensitivity: "base" });

/**
 * Some locales skip punctuation when comparing, `/` included. A directory's
 * name then says nothing about where its files sort, so the walk reads them all.
 */
const pathOrderIgnoresSeparators = letterOrder.resolvedOptions().ignorePunctuation;

/**
 * The first `limit` paths under `root` in descending `localeCompare` order,
 * opening only the directories that can hold them. For files without a day directory.
 *
 * `localeCompare` settles two strings at their first differing letter. So when
 * two entries differ by more than case or accents, everything below one sorts
 * before everything below the other, and the later one can wait. Entries that
 * differ only by case or accents are decided by the rest of the path: those are
 * read together and sorted by full path.
 */
async function collectNewestPaths(
  root: ContainedDir,
  limit: number,
  readDir: ReadDir,
): Promise<string[]> {
  const entries = [
    ...root.files.map((file) => ({ key: file, dir: undefined })),
    ...root.subdirs.map((dir) => ({ key: `${dir}${path.sep}`, dir })),
  ].sort((left, right) => right.key.localeCompare(left.key));

  const newest: string[] = [];
  for (let start = 0; start < entries.length && newest.length < limit; ) {
    let end = start + 1;
    while (end < entries.length && letterOrder.compare(entries[start].key, entries[end].key) === 0) end += 1;
    const group: string[] = [];
    for (const { key, dir } of entries.slice(start, end)) {
      if (dir === undefined) {
        group.push(key);
        continue;
      }
      // Loops, not `push(...paths)`: a large limit would overflow the argument list.
      for (const file of await collectNewestPaths(await readDir(dir), limit - newest.length, readDir)) group.push(file);
    }
    if (end - start > 1) group.sort((left, right) => right.localeCompare(left));
    for (const file of group) newest.push(file);
    start = end;
  }
  return newest.slice(0, limit);
}

/**
 * Fingerprint of the entity entries a migration's completion verdict depends
 * on: the sorted entry names plus each entry's identity and timestamps. Two
 * runs over the same entries produce the same string, and an in-place edit of
 * an entity file changes it.
 */
export async function fingerprintEntityEntries(entitiesDir: string): Promise<string> {
  let names: string[];
  try {
    names = (await readdir(entitiesDir))
      .filter((name) => path.extname(name) === ".md" && !isMacOsReplicationJunkBasename(name))
      .sort();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return "missing";
    throw error;
  }
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(`${name.length}:${name}:`);
    try {
      const entry = await lstat(path.join(entitiesDir, name), { bigint: true });
      hash.update(`${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      hash.update("missing");
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Stat a batch of files and return their mtimes, `null` for files that
 * vanished (ENOENT). A backend read failure (EACCES/EIO/…) throws with its
 * errno code intact so the caller can omit an unreadable corpus instead of
 * publishing a stale freshness value.
 */
export async function statMtimes(paths: readonly string[]): Promise<Array<number | null>> {
  const results: Array<number | null> = new Array(paths.length).fill(null);
  // Fixed-size batches: an unbounded Promise.all submits one libuv operation
  // per file at once, and the worker and main thread share that threadpool, so
  // a large bulk import would delay every other filesystem operation.
  const STAT_BATCH_SIZE = 256;
  for (let start = 0; start < paths.length; start += STAT_BATCH_SIZE) {
    await Promise.all(paths.slice(start, start + STAT_BATCH_SIZE).map(async (filePath, offset) => {
      try {
        const entry = await stat(filePath);
        results[start + offset] = entry.mtimeMs;
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return;
        throw error;
      }
    }));
  }
  return results;
}
