import assert from "node:assert/strict";
import { copyFileSync, existsSync, renameSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { log } from "./logger.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import {
  __setProjectionRowUpdateRetryDelaysForTest,
  projectionRowUpdateStats,
  waitingProjectionRowUpdates,
  whenProjectionRowUpdatesSettled,
} from "./memory-projection-row-updates.js";
import { getMemoryProjectionPath, markProjectedMemoryPathInvalid, updateProjectedMemoryPath } from "./memory-projection-store.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { StorageManager } from "./storage.js";

// #4018: a row update that finds the projection locked by another connection
// returns at once and lands later. It used to hold the event loop for 5 s and
// was then lost.

interface ProjectedRow {
  path_rel: string;
  path_valid: number;
}

interface Fixture {
  memoryDir: string;
  ids: [string, string, string];
  /** Opens a second connection that holds the projection's write lock. */
  lock(): BetterSqlite3Database;
  row(memoryId: string): ProjectedRow;
}

async function projectionWithThreeMemories(t: TestContext): Promise<Fixture> {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-row-updates-"));
  t.after(async () => {
    __setProjectionRowUpdateRetryDelaysForTest(null);
    await whenProjectionRowUpdatesSettled();
    await rm(memoryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const first = await storage.writeMemory("fact", "the first row update test memory", { source: "test" });
  const second = await storage.writeMemory("fact", "the second row update test memory", { source: "test" });
  const third = await storage.writeMemory("fact", "the third row update test memory", { source: "test" });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const dbPath = getMemoryProjectionPath(memoryDir);
  const row = (memoryId: string): ProjectedRow => {
    const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      // SAFETY: both columns are NOT NULL in the projection schema, and the rebuild wrote a row for each memory.
      return db.prepare("SELECT path_rel, path_valid FROM memory_current WHERE memory_id = ?").get(memoryId) as ProjectedRow;
    } finally {
      db.close();
    }
  };
  const lock = (): BetterSqlite3Database => {
    const holder = openBetterSqlite3(dbPath, { fileMustExist: true });
    holder.exec("BEGIN IMMEDIATE");
    return holder;
  };
  const ids: [string, string, string] = [first.id, second.id, third.id];
  for (const id of ids) assert.equal(row(id).path_valid, 1);
  return { memoryDir, ids, lock, row };
}

function release(holder: BetterSqlite3Database): void {
  holder.exec("COMMIT");
  holder.close();
}

test("a row update returns at once while another connection holds the write lock, and lands after the release", async (t) => {
  const { memoryDir, ids, lock, row } = await projectionWithThreeMemories(t);
  const [memoryId] = ids;
  const pathRel = row(memoryId).path_rel;
  const before = { ...projectionRowUpdateStats };
  const holder = lock();
  let waitedMs: number;
  try {
    const startedAt = performance.now();
    markProjectedMemoryPathInvalid(memoryDir, memoryId);
    waitedMs = performance.now() - startedAt;
    assert.deepEqual(row(memoryId), { path_rel: pathRel, path_valid: 1 }, "the update cannot land while the lock is held");
  } finally {
    release(holder);
  }
  // The bound is 20 ms. The margin is for a busy host, and is still far below the 5 s it used to take.
  assert.ok(waitedMs < 2_000, `the call returned after ${Math.round(waitedMs)} ms`);
  assert.equal(projectionRowUpdateStats.deferred, before.deferred + 1);
  assert.equal(projectionRowUpdateStats.lockedTries, before.lockedTries + 1);

  await whenProjectionRowUpdatesSettled();
  assert.deepEqual(row(memoryId), { path_rel: pathRel, path_valid: 0 }, "the update landed after the lock was released");
  assert.equal(projectionRowUpdateStats.dropped, before.dropped);
});

test("a later update of the same row replaces one that still waits for the lock", async (t) => {
  const { memoryDir, ids, lock, row } = await projectionWithThreeMemories(t);
  const [memoryId] = ids;
  const holder = lock();
  try {
    markProjectedMemoryPathInvalid(memoryDir, memoryId);
  } finally {
    release(holder);
  }
  // The memory moves again before the first update was tried a second time.
  updateProjectedMemoryPath(memoryDir, memoryId, "cold/facts/moved.md");
  assert.equal(waitingProjectionRowUpdates(), 1, "one update waits for this row, the later one");

  await whenProjectionRowUpdatesSettled();
  assert.deepEqual(row(memoryId), { path_rel: "cold/facts/moved.md", path_valid: 1 }, "the row ends on the later state");
});

test("updates that arrive while others wait are queued without a try of their own, and land together", async (t) => {
  const { memoryDir, ids, lock, row } = await projectionWithThreeMemories(t);
  const [first, second, third] = ids;
  const before = { ...projectionRowUpdateStats };
  const holder = lock();
  try {
    markProjectedMemoryPathInvalid(memoryDir, first);
    markProjectedMemoryPathInvalid(memoryDir, second);
    updateProjectedMemoryPath(memoryDir, third, "cold/facts/third.md");
  } finally {
    release(holder);
  }
  assert.equal(projectionRowUpdateStats.lockedTries, before.lockedTries + 1, "only the first update waited for the lock");
  assert.equal(projectionRowUpdateStats.deferred, before.deferred + 3);
  assert.equal(waitingProjectionRowUpdates(), 3);

  await whenProjectionRowUpdatesSettled();
  assert.equal(row(first).path_valid, 0);
  assert.equal(row(second).path_valid, 0);
  assert.deepEqual(row(third), { path_rel: "cold/facts/third.md", path_valid: 1 });
  assert.equal(projectionRowUpdateStats.dropped, before.dropped);
});

test("a queued batch compiles one statement per SQL shape, not one per update", async (t) => {
  const { memoryDir, ids, lock, row } = await projectionWithThreeMemories(t);
  const [first, second, third] = ids;
  const before = { ...projectionRowUpdateStats };
  const holder = lock();
  try {
    markProjectedMemoryPathInvalid(memoryDir, first);
    updateProjectedMemoryPath(memoryDir, second, "cold/facts/second.md");
    markProjectedMemoryPathInvalid(memoryDir, third);
  } finally {
    release(holder);
  }

  await whenProjectionRowUpdatesSettled();
  assert.equal(
    projectionRowUpdateStats.preparedStatements,
    before.preparedStatements + 2,
    "three updates of two SQL shapes share two compiled statements",
  );
  assert.equal(row(first).path_valid, 0);
  assert.deepEqual(row(second), { path_rel: "cold/facts/second.md", path_valid: 1 });
  assert.equal(row(third).path_valid, 0);
});

test("an update whose file a rebuild replaces right after it was opened lands in the new file", async (t) => {
  const { memoryDir, ids: [id], row } = await projectionWithThreeMemories(t);
  __setProjectionRowUpdateRetryDelaysForTest([5, 5]);
  const dbPath = getMemoryProjectionPath(memoryDir);
  const rebuilt = `${dbPath}.rebuilt`;
  copyFileSync(dbPath, rebuilt);
  const probe = openBetterSqlite3(dbPath);
  const proto: BetterSqlite3Database = Object.getPrototypeOf(probe);
  probe.close();
  const { transaction } = proto;
  // The update has opened the old file and has not locked it yet.
  t.mock.method(proto, "transaction", function (this: BetterSqlite3Database, ...args: Parameters<typeof transaction>) {
    if (existsSync(rebuilt)) {
      const swapper = openBetterSqlite3(dbPath, { timeout: 0 });
      swapper.pragma("journal_mode = DELETE");
      swapper.exec("BEGIN EXCLUSIVE");
      renameSync(rebuilt, dbPath);
      swapper.close();
    }
    return transaction.apply(this, args);
  });

  updateProjectedMemoryPath(memoryDir, id, "cold/facts/moved.md");

  assert.equal(existsSync(rebuilt), false, "the file was replaced during the update");
  await whenProjectionRowUpdatesSettled();
  assert.equal(row(id).path_rel, "cold/facts/moved.md");
});

test("row updates that never get the lock are counted and logged, and the next one lands", async (t) => {
  const { memoryDir, ids, lock, row } = await projectionWithThreeMemories(t);
  const [first, second] = ids;
  __setProjectionRowUpdateRetryDelaysForTest([5, 5]);
  const warnings = t.mock.method(log, "warn", (..._args: Parameters<typeof log.warn>) => {});
  const before = { ...projectionRowUpdateStats };
  const holder = lock();
  try {
    markProjectedMemoryPathInvalid(memoryDir, first);
    markProjectedMemoryPathInvalid(memoryDir, second);
    await whenProjectionRowUpdatesSettled();
  } finally {
    release(holder);
  }
  assert.equal(projectionRowUpdateStats.dropped, before.dropped + 2);
  assert.equal(projectionRowUpdateStats.lockedTries, before.lockedTries + 3, "the first try and the two later ones");
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /dropped 2 row update\(s\)/);
  assert.equal(row(first).path_valid, 1);
  assert.equal(row(second).path_valid, 1);

  markProjectedMemoryPathInvalid(memoryDir, first);
  assert.equal(row(first).path_valid, 0);
});
