import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  acquireBackfillRunLock,
  BACKFILL_STATE_VERSION,
  BackfillRunLockedError,
  backfillRunLockPath,
  backfillStatePath,
  emptyBackfillState,
  loadBackfillState,
  saveBackfillState,
} from "./state.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-backfill-state-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("loadBackfillState returns empty state when no state file exists", async () => {
  await withDir(async (memoryDir) => {
    const loaded = await loadBackfillState(memoryDir);
    assert.deepEqual(loaded.state, emptyBackfillState());
    assert.equal(loaded.warning, undefined);
  });
});

test("saveBackfillState persists under <memoryDir>/state/backfill/state.json", async () => {
  await withDir(async (memoryDir) => {
    const state = emptyBackfillState();
    state.importedSessions.claude = { "s-1": "2026-01-01T00:00:00.000Z" };
    state.turnFingerprints.push("0123456789abcdef");
    state.recallBaselines["qhash"] = {
      recordedAt: "2026-01-01T00:00:00.000Z",
      hits: 1,
      total: 12,
      byLanguage: { en: { hits: 1, total: 6 } },
    };
    const savedPath = await saveBackfillState(memoryDir, state);
    assert.equal(savedPath, backfillStatePath(memoryDir));
    assert.equal(new URL(`file://${savedPath}`).pathname, savedPath);

    const raw = await readFile(savedPath, "utf8");
    assert.match(raw, /"version": 1/);

    const loaded = await loadBackfillState(memoryDir);
    assert.deepEqual(loaded.state, state);
  });
});

test("loadBackfillState tolerates a corrupt or foreign-version state file", async () => {
  await withDir(async (memoryDir) => {
    const statePath = backfillStatePath(memoryDir);
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(statePath, "{not json", "utf8");
    const corrupt = await loadBackfillState(memoryDir);
    assert.deepEqual(corrupt.state, emptyBackfillState());
    assert.match(corrupt.warning ?? "", /unreadable backfill state/);

    await writeFile(statePath, JSON.stringify({ version: 99 }), "utf8");
    const foreign = await loadBackfillState(memoryDir);
    assert.deepEqual(foreign.state, emptyBackfillState());
    assert.match(foreign.warning ?? "", /invalid backfill state/);
  });
});

test("loadBackfillState fills defaults for a partial state file", async () => {
  await withDir(async (memoryDir) => {
    const statePath = backfillStatePath(memoryDir);
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify({ version: BACKFILL_STATE_VERSION }), "utf8");
    const loaded = await loadBackfillState(memoryDir);
    assert.deepEqual(loaded.state, emptyBackfillState());
  });
});

test("acquireBackfillRunLock refuses a second concurrent acquisition and releases cleanly", async () => {
  await withDir(async (memoryDir) => {
    const first = await acquireBackfillRunLock(memoryDir);
    await assert.rejects(
      () => acquireBackfillRunLock(memoryDir),
      (error: Error) => error instanceof BackfillRunLockedError && error.lockPid === process.pid,
    );
    await first.release();
    const second = await acquireBackfillRunLock(memoryDir);
    await second.release();
  });
});

test("acquireBackfillRunLock reclaims a lock whose recorded pid is dead", async () => {
  await withDir(async (memoryDir) => {
    const lockPath = backfillRunLockPath(memoryDir);
    await mkdir(path.dirname(lockPath), { recursive: true });
    // A dead-but-plausible pid: scanning upward for a guaranteed-free pid is
    // flaky, so use a pid space far above any real allocation (pid reuse is
    // only a hazard on systems with >2^22 pids).
    await writeFile(lockPath, JSON.stringify({ pid: 4_194_304, startedAt: "2026-01-01T00:00:00.000Z" }));
    const lock = await acquireBackfillRunLock(memoryDir);
    // SAFETY: the lock writer emits {pid, startedAt}; the assertion reads only pid.
    const meta = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number };
    assert.equal(meta.pid, process.pid);
    await lock.release();
  });
});

test("acquireBackfillRunLock refuses a lock held by a live foreign pid", async () => {
  await withDir(async (memoryDir) => {
    const lockPath = backfillRunLockPath(memoryDir);
    await mkdir(path.dirname(lockPath), { recursive: true });
    // pid 1 is always alive (init/launchd) and never ours.
    await writeFile(lockPath, JSON.stringify({ pid: 1, startedAt: "2026-01-01T00:00:00.000Z" }));
    await assert.rejects(() => acquireBackfillRunLock(memoryDir), BackfillRunLockedError);
  });
});

test("release does not delete a lock that was reclaimed and recreated", async () => {
  await withDir(async (memoryDir) => {
    const lockPath = backfillRunLockPath(memoryDir);
    const first = await acquireBackfillRunLock(memoryDir);
    // Simulate a foreign takeover: overwrite the file with another pid.
    await writeFile(lockPath, JSON.stringify({ pid: 1, startedAt: "2026-01-01T00:00:00.000Z" }));
    await first.release();
    // SAFETY: the simulated takeover writes {pid, startedAt}; the assertion reads only pid.
    const meta = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number };
    assert.equal(meta.pid, 1);
  });
});

test("acquireBackfillRunLock refuses an unparseable fresh lock but a dead-pid stale one reclaims", async () => {
  await withDir(async (memoryDir) => {
    const lockPath = backfillRunLockPath(memoryDir);
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, "not json", "utf8");
    await assert.rejects(
      () => acquireBackfillRunLock(memoryDir),
      (error: Error) => error instanceof BackfillRunLockedError && /unparseable/.test(error.message),
    );
    await rm(lockPath);
    // A dead-pid lock reclaims immediately (no stale-age wait).
    await writeFile(lockPath, JSON.stringify({ pid: 4_194_304 }));
    const lock = await acquireBackfillRunLock(memoryDir);
    await lock.release();
  });
});

test("release never throws on an unreadable lock — left for stale reclaim", async () => {
  await withDir(async (memoryDir) => {
    const lockPath = backfillRunLockPath(memoryDir);
    const lock = await acquireBackfillRunLock(memoryDir);
    // Replace the lock with a directory: readFile fails with EISDIR on every
    // fs and privilege level (chmod 0o000 is silently ignored under root),
    // so readRunLockMeta rethrows and release must treat it as "not owned".
    await rm(lockPath);
    await mkdir(lockPath);
    await lock.release();
    // The unreadable path is left for the stale-lock reclaimer, not removed.
    const lockIsDir = await readFile(lockPath).then(
      () => false,
      () => true,
    );
    assert.equal(lockIsDir, true);
    await rm(lockPath, { recursive: true, force: true });
  });
});
