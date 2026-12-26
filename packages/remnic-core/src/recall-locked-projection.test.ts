import assert from "node:assert/strict";
import { mkdtemp, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseConfig } from "./config.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { __setProjectionReadonlyOpenerForTest, getMemoryProjectionPath } from "./memory-projection-store.js";
import { Orchestrator } from "./orchestrator.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";

// #3997: recall reads the projection without waiting for a lock. It used to answer from the newest
// 48 memories as soon as one read met a lock, although most locks are gone after a few milliseconds.

/** More memories than the fallback window holds, all newer than the one that is asked for. */
const NEWER_MEMORIES = 60;

async function fixture(t: test.TestContext) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-locked-projection-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: false,
    embeddingFallbackEnabled: false, namespacesEnabled: false,
  }));
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  await orchestrator.storage.writeMemory("fact", "Citrine launch port is 8312.", { source: "runbook" });
  for (let i = 0; i < NEWER_MEMORIES; i += 1) {
    await orchestrator.storage.writeMemory("fact", `Badger survey ${i} counted ${i + 3} setts.`, { source: "import" });
  }
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });

  /** Runs `onOpen` right after each open of the projection for reading, with the number of opens so far. */
  function watchOpens(onOpen: (count: number) => void) {
    const opens = { count: 0 };
    t.after(__setProjectionReadonlyOpenerForTest((file, options) => {
      const db = openBetterSqlite3(file, options);
      opens.count += 1;
      onOpen(opens.count);
      return db;
    }));
    return opens;
  }
  return {
    dbPath: getMemoryProjectionPath(memoryDir),
    watchOpens,
    recall: (abortSignal?: AbortSignal) => orchestrator.recall("Citrine port", "locked-projection", {
      interactiveRecall: true, mode: "full", topK: 1, abortSignal,
    }),
  };
}

/** Locks readers out, as a commit does under a rollback journal and the last close does under WAL. */
function lockReadersOut(dbPath: string, journalMode: "delete" | "wal") {
  const writer = openBetterSqlite3(dbPath);
  if (journalMode === "wal") writer.pragma("locking_mode = EXCLUSIVE");
  assert.equal(writer.pragma(`journal_mode = ${journalMode}`, { simple: true }), journalMode);
  writer.exec("BEGIN EXCLUSIVE");
  writer.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('lockedBy', 'test')").run();
  return () => {
    writer.exec("COMMIT");
    writer.close();
  };
}

for (const journalMode of ["delete", "wal"] as const) {
  test(`recall finds an older memory although its first read meets a short lock (${journalMode})`, async (t) => {
    const { dbPath, recall, watchOpens } = await fixture(t);
    const release = lockReadersOut(dbPath, journalMode);
    // The first read opens the plan and always meets the lock; the retry reuses that cached
    // connection (one open per plan, not per recall), so the release fires off that single open.
    const opens = watchOpens((count) => {
      if (count === 1) setImmediate(release);
    });
    assert.match(await recall(), /8312/);
    assert.equal(opens.count, 1);
  });
}

test("a lock that stays is given up on, without holding the event loop", async (t) => {
  const { dbPath, recall, watchOpens } = await fixture(t);
  const release = lockReadersOut(dbPath, "delete");
  try {
    let turnsBetweenReads = 0;
    const opens = watchOpens(() => {
      setImmediate(() => { turnsBetweenReads += 1; });
    });
    // The newest memories do not hold the answer, so the recall comes back without it. The plan
    // cache opens once and every retry reuses the connection across sleeps, so the event loop
    // is never held while the lock persists.
    assert.doesNotMatch(await recall(), /8312/);
    assert.equal(opens.count, 1);
    assert.equal(turnsBetweenReads, 1);
  } finally {
    release();
  }
});

test("a recall that is cancelled while it waits for the lock stops reading", async (t) => {
  const { dbPath, recall, watchOpens } = await fixture(t);
  const release = lockReadersOut(dbPath, "delete");
  try {
    const caller = new AbortController();
    const opens = watchOpens(() => {
      setImmediate(() => caller.abort());
    });
    assert.equal(await recall(caller.signal), "");
    assert.equal(opens.count, 1);
  } finally {
    release();
  }
});

test("a damaged projection is not read again", async (t) => {
  const { dbPath, recall, watchOpens } = await fixture(t);
  await truncate(dbPath, 5000);
  const opens = watchOpens(() => {});
  assert.doesNotMatch(await recall(), /8312/);
  assert.equal(opens.count, 1);
});
