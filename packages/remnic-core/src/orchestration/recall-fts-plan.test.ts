import assert from "node:assert/strict";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { parseConfig } from "../config.js";
import { rebuildMemoryProjection } from "../maintenance/rebuild-memory-projection.js";
import {
  __setProjectionReadonlyOpenerForTest,
  getMemoryProjectionPath,
} from "../memory-projection-store.js";
import { Orchestrator } from "../orchestrator.js";
import { parseRecallSearchQuery } from "../recall-tokenization.js";
import { openBetterSqlite3, type BetterSqlite3Database } from "../runtime/better-sqlite.js";
import { StorageManager } from "../storage.js";
import {
  __setRecallFtsPlanLimitForTest,
  closeRecallFtsPlans,
  noteProjectionRebuildEnded,
  noteProjectionRebuildStarted,
  recallFtsPlanStats,
  searchRecallFtsPaths,
} from "./recall-fts-plan.js";

async function fixture(t: TestContext, contents: readonly string[] = ["the launch port is 8312."]) {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-recall-fts-plan-"));
  t.after(async () => {
    closeRecallFtsPlans(dir);
    __setRecallFtsPlanLimitForTest(null);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  for (const content of contents) await storage.writeMemory("fact", content, { source: "test" });
  await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });
  return { dir, storage };
}

test("a repeated FTS lookup reuses the open plan and answers identically", async (t) => {
  const { dir } = await fixture(t);
  const before = { ...recallFtsPlanStats };
  const query = parseRecallSearchQuery("launch port");

  const first = searchRecallFtsPaths(dir, query, 48);
  const second = searchRecallFtsPaths(dir, query, 48);
  assert.ok(first !== null && first.length === 1, "FTS hit for the seeded memory");
  assert.deepEqual(second, first);
  assert.equal(recallFtsPlanStats.opens, before.opens + 1, "two recalls opened the projection once");
  assert.equal(recallFtsPlanStats.reuses, before.reuses + 1, "the second recall reused the plan");
});

test("a plan cached before a publish sees the new build's rows", async (t) => {
  const { dir, storage } = await fixture(t);
  const before = { ...recallFtsPlanStats };
  const query = parseRecallSearchQuery("launch");
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);

  await storage.writeMemory("fact", "the launch window is noon.", { source: "test" });
  await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });

  const after = searchRecallFtsPaths(dir, query, 48);
  assert.equal(after?.length, 2, "the publish is visible through the cached plan");
  assert.equal(recallFtsPlanStats.opens, before.opens + 1, "publish lands in the same file: no reopen");
});

test("a failed busy-timeout setup closes the newly opened database", async (t) => {
  const { dir } = await fixture(t);
  const opened: BetterSqlite3Database[] = [];
  const restore = __setProjectionReadonlyOpenerForTest((file, options) => {
    const db = openBetterSqlite3(file, options);
    opened.push(db);
    db.pragma = () => {
      throw new Error("pragma failed");
    };
    return db;
  });
  const query = parseRecallSearchQuery("launch");
  try {
    assert.deepEqual(searchRecallFtsPaths(dir, query, 48), []);
    assert.equal(opened.length, 1);
    assert.equal(opened[0]?.open, false, "failed setup did not leave a reader open");
  } finally {
    restore();
    for (const db of opened) if (db.open) db.close();
  }
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1, "a healthy open can retry");
});

test("orchestrator shutdown releases the cached WAL reader", async (t) => {
  const { dir } = await fixture(t);
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir: dir, workspaceDir: path.join(dir, "workspace"), qmdEnabled: false,
  }));
  try {
    assert.equal(searchRecallFtsPaths(dir, parseRecallSearchQuery("launch"), 48)?.length, 1);
  } finally {
    await orchestrator.destroy();
  }
  const writer = openBetterSqlite3(getMemoryProjectionPath(dir));
  try {
    assert.equal(writer.pragma("journal_mode = delete", { simple: true }), "delete");
  } finally {
    writer.close();
  }
});

test("a missing projection returns an empty result and a replaced file reopens", async (t) => {
  const { dir } = await fixture(t);
  const query = parseRecallSearchQuery("launch");
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
  const before = { ...recallFtsPlanStats };

  const dbPath = getMemoryProjectionPath(dir);
  for (const suffix of ["", "-wal", "-shm"]) await unlink(`${dbPath}${suffix}`).catch(() => undefined);
  assert.deepEqual(searchRecallFtsPaths(dir, query, 48), [], "gone file: empty, not a cached ghost");

  const storage = new StorageManager(dir);
  await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1, "fresh file resolves again");
  assert.equal(recallFtsPlanStats.opens, before.opens + 1, "the replaced inode forced one new open");
});

test("a zero plan limit reproduces the open-per-recall behavior", async (t) => {
  const { dir } = await fixture(t);
  __setRecallFtsPlanLimitForTest(0);
  const before = { ...recallFtsPlanStats };
  const query = parseRecallSearchQuery("launch port");

  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
  assert.equal(recallFtsPlanStats.opens, before.opens + 2, "every recall opened the projection");
});

test("the LRU evicts the least recently used plan", async (t) => {
  const one = await fixture(t, ["alpha anchor for the first store."]);
  const two = await fixture(t, ["beta anchor for the second store."]);
  __setRecallFtsPlanLimitForTest(1);
  const before = { ...recallFtsPlanStats };

  assert.equal(searchRecallFtsPaths(one.dir, parseRecallSearchQuery("alpha"), 48)?.length, 1);
  assert.equal(searchRecallFtsPaths(two.dir, parseRecallSearchQuery("beta"), 48)?.length, 1);
  assert.equal(recallFtsPlanStats.drops, before.drops + 1, "the first plan was evicted");
  assert.equal(searchRecallFtsPaths(one.dir, parseRecallSearchQuery("alpha"), 48)?.length, 1);
  assert.equal(recallFtsPlanStats.opens, before.opens + 3, "the evicted plan reopened");
});

test("a directory without a projection answers empty, not locked", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-recall-fts-plan-empty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.deepEqual(searchRecallFtsPaths(dir, parseRecallSearchQuery("anything"), 48), []);
});

test("during a rebuild window no reader is cached, and caching resumes after", async (t) => {
  const { dir } = await fixture(t);
  const query = parseRecallSearchQuery("launch port");
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
  const before = { ...recallFtsPlanStats };

  noteProjectionRebuildStarted(dir);
  try {
    assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
    assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
    assert.equal(recallFtsPlanStats.opens, before.opens + 2,
      "every recall inside the window opened a transient connection");
    assert.equal(recallFtsPlanStats.reuses, before.reuses, "no plan was reused or kept");
  } finally {
    noteProjectionRebuildEnded(dir);
  }
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
  assert.equal(recallFtsPlanStats.reuses, before.reuses, "first recall after the window reopens");
  assert.equal(searchRecallFtsPaths(dir, query, 48)?.length, 1);
  assert.equal(recallFtsPlanStats.reuses, before.reuses + 1, "the plan caches again after the window");
});
