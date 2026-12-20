/**
 * Durable backfill state: which sessions were imported, the short fingerprint
 * of every turn already sent, and the recorded recall baselines.
 *
 * Stored at `<memoryDir>/state/backfill/state.json` with an atomic
 * write-then-rename so an interrupted run never leaves a half-written file.
 * A corrupt or foreign-version state file yields a fresh empty state plus a
 * warning instead of blocking a backfill run.
 */

import { statSync } from "node:fs";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { isErrnoCode, isNotFoundError } from "../utils/errno.js";
import type { BackfillState } from "./types.js";

export const BACKFILL_STATE_VERSION = 1 as const;

const recallLanguageTallySchema = z.looseObject({
  hits: z.number(),
  total: z.number(),
});

const recallBaselineSchema = z.looseObject({
  recordedAt: z.string(),
  hits: z.number(),
  total: z.number(),
  byLanguage: z.record(z.string(), recallLanguageTallySchema),
});

const backfillStateSchema = z.looseObject({
  version: z.literal(BACKFILL_STATE_VERSION),
  firstImportAt: z.string().optional(),
  importedSessions: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  turnFingerprints: z.array(z.string()).optional(),
  recallBaselines: z.record(z.string(), recallBaselineSchema).optional(),
});

export function backfillStatePath(memoryDir: string): string {
  return path.join(memoryDir, "state", "backfill", "state.json");
}

export function emptyBackfillState(): BackfillState {
  return {
    version: BACKFILL_STATE_VERSION,
    importedSessions: {},
    turnFingerprints: [],
    recallBaselines: {},
  };
}

export interface LoadedBackfillState {
  state: BackfillState;
  warning?: string;
}

export async function loadBackfillState(memoryDir: string): Promise<LoadedBackfillState> {
  const statePath = backfillStatePath(memoryDir);
  let rawText: string;
  try {
    rawText = await readFile(statePath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) return { state: emptyBackfillState() };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      state: emptyBackfillState(),
      warning: `ignoring unreadable backfill state at ${statePath}`,
    };
  }
  const validated = backfillStateSchema.safeParse(parsed);
  if (!validated.success) {
    return {
      state: emptyBackfillState(),
      warning: `ignoring invalid backfill state at ${statePath}`,
    };
  }
  const data = validated.data;
  const state: BackfillState = {
    version: BACKFILL_STATE_VERSION,
    importedSessions: data.importedSessions ?? {},
    turnFingerprints: data.turnFingerprints ?? [],
    recallBaselines: data.recallBaselines ?? {},
  };
  if (data.firstImportAt !== undefined) state.firstImportAt = data.firstImportAt;
  return { state };
}

export async function saveBackfillState(memoryDir: string, state: BackfillState): Promise<string> {
  const statePath = backfillStatePath(memoryDir);
  const dir = path.dirname(statePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${statePath}.${process.pid}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tempPath, statePath);
  return statePath;
}

// ---------------------------------------------------------------------------
// Backfill run lock — one state mutator at a time (hermes-backfill's
// "two writers never clash" rule, transferred).
//
// `state.json` is a whole-file document: two concurrent mutators (two imports,
// or an import racing a `check --baseline` write) would each save a snapshot
// taken before the other's marks, silently losing imported-session records —
// which means history gets re-sent on the next run. Any mutation of backfill
// state therefore requires the run lock: an import holds it for the whole
// replay, a `check --baseline` holds it only around its write.
//
// The lock is a single file created with `wx` (create-or-fail). A lock left
// by a crashed run is reclaimed only when its recorded pid is dead (or the
// file is unparseable and stale-aged); the reclaim renames the file aside
// atomically so two competing reclaimers cannot both win.
// ---------------------------------------------------------------------------

export class BackfillRunLockedError extends Error {
  readonly lockPid?: number;
  constructor(message: string, lockPid?: number) {
    super(message);
    this.name = "BackfillRunLockedError";
    this.lockPid = lockPid;
  }
}

const BACKFILL_RUN_LOCK_STALE_MS = 10 * 60 * 1000;

export function backfillRunLockPath(memoryDir: string): string {
  return path.join(memoryDir, "state", "backfill", "run.lock");
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the pid exists but is owned by another user — still held.
    return !isErrnoCode(error, "ESRCH");
  }
}

const runLockMetaSchema = z.looseObject({
  pid: z.number().optional(),
  startedAt: z.string().optional(),
});

type RunLockMeta = z.infer<typeof runLockMetaSchema>;

async function readRunLockMeta(lockPath: string): Promise<{ meta: RunLockMeta; mtimeMs: number } | undefined> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const mtimeMs = statSync(lockPath).mtimeMs;
    try {
      const parsed = runLockMetaSchema.safeParse(JSON.parse(raw));
      return { meta: parsed.success ? parsed.data : {}, mtimeMs };
    } catch {
      return { meta: {}, mtimeMs };
    }
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

export interface BackfillRunLock {
  /** Releases the lock file. Idempotent; never throws. */
  release: () => Promise<void>;
}

async function createRunLock(lockPath: string): Promise<BackfillRunLock | undefined> {
  const meta = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) return undefined;
    throw error;
  }
  try {
    await handle.writeFile(meta, "utf8");
  } catch (error) {
    // Remove the lock this attempt just created so a half-initialized file
    // cannot block mutators for the stale window. Unconditional unlink is
    // safe here: the file still carries this attempt's exclusive create.
    await unlink(lockPath).catch(() => undefined);
    throw error;
  } finally {
    await handle.close();
  }
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      // Only remove the lock we still own: read the token before unlinking
      // so a reclaimed-and-recreated file is never deleted out from under a
      // newer holder. Never throws — it runs in `finally` around the replay
      // result, and a lock it cannot read or remove is left for stale reclaim
      // rather than masking that result.
      try {
        const current = await readRunLockMeta(lockPath);
        if (current !== undefined && current.meta.pid === process.pid) {
          await unlink(lockPath);
        }
      } catch {
        // Best effort — leftover lock resolves via dead-pid/stale reclaim.
      }
    },
  };
}

export async function acquireBackfillRunLock(memoryDir: string): Promise<BackfillRunLock> {
  const lockPath = backfillRunLockPath(memoryDir);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const first = await createRunLock(lockPath);
  if (first !== undefined) return first;

  const existing = await readRunLockMeta(lockPath);
  if (existing === undefined) {
    const retry = await createRunLock(lockPath);
    if (retry !== undefined) return retry;
    throw new BackfillRunLockedError("another backfill is running — try again when it finishes");
  }
  const pid = existing.meta.pid;
  const liveHolder = pid !== undefined && processIsRunning(pid);
  const stale = Date.now() - existing.mtimeMs > BACKFILL_RUN_LOCK_STALE_MS;
  if (liveHolder) {
    throw new BackfillRunLockedError(
      `another backfill is already running (pid ${pid}) — let it finish or stop it first`,
      pid,
    );
  }
  // A recorded-but-dead pid reclaims at any age; an unparseable lock (no pid)
  // reclaims only once stale-aged so a writer mid-`wx`-create is never raced.
  if (pid === undefined && !stale) {
    throw new BackfillRunLockedError(
      "a backfill run lock is held by an unparseable fresh lock — retry shortly, or remove " +
        `${lockPath} if no backfill is running`,
    );
  }

  // Stale, dead-pid lock: rename it aside to claim the reclaim atomically —
  // a competing reclaimer loses the rename and sees the fresh lock instead.
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    await rename(lockPath, reclaimPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      const retry = await createRunLock(lockPath);
      if (retry !== undefined) return retry;
    }
    throw new BackfillRunLockedError("another backfill is running — try again when it finishes");
  }
  try {
    // Verify the file we moved is the same stale lock we inspected: a delayed
    // contender can rename a *new* live lock created after our rename, which
    // would hand it a second hold. Different content → put it back and bow out.
    const reclaimed = await readRunLockMeta(reclaimPath);
    const sameLock =
      reclaimed !== undefined &&
      reclaimed.mtimeMs === existing.mtimeMs &&
      reclaimed.meta.pid === existing.meta.pid &&
      reclaimed.meta.startedAt === existing.meta.startedAt;
    if (!sameLock || (reclaimed !== undefined && reclaimed.meta.pid !== undefined && processIsRunning(reclaimed.meta.pid))) {
      await rename(reclaimPath, lockPath).catch(() => undefined);
      throw new BackfillRunLockedError("another backfill is running — try again when it finishes");
    }
    const retry = await createRunLock(lockPath);
    if (retry === undefined) {
      throw new BackfillRunLockedError("another backfill is running — try again when it finishes");
    }
    return retry;
  } finally {
    // Drop only the stale file we set aside: after a rename-back it no
    // longer exists, and a live lock must never be unlinked from here.
    const leftover = await readRunLockMeta(reclaimPath).catch(() => undefined);
    if (
      leftover !== undefined &&
      leftover.mtimeMs === existing.mtimeMs &&
      leftover.meta.pid === existing.meta.pid &&
      leftover.meta.startedAt === existing.meta.startedAt
    ) {
      await unlink(reclaimPath).catch(() => undefined);
    }
  }
}
