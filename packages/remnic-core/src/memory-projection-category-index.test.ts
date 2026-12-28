import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { readProjectedMemoryIdsByCategoryStatus } from "./memory-projection-category-status.js";
import { getMemoryProjectionPath, initializeMemoryProjectionDb } from "./memory-projection-store.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { StorageManager } from "./storage.js";

async function withProjectedStore(run: (memoryDir: string, storage: StorageManager) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-category-index-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(memoryDir, storage);
  } finally {
    await rm(memoryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("the (category, status) composite index is created with the projection schema", async () => {
  await withProjectedStore(async (memoryDir, storage) => {
    await storage.writeMemory("rule", "indexed rule", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    try {
      const index = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory_current' AND name = 'idx_memory_current_category_status'")
        .get();
      assert.ok(index, "idx_memory_current_category_status must exist after the projection is built");
    } finally {
      db.close();
    }
  });
});

test("initializeMemoryProjectionDb adds the index to a projection built before it existed", async () => {
  await withProjectedStore(async (memoryDir, storage) => {
    await storage.writeMemory("rule", "legacy projection rule", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    let db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    try {
      // Simulate a projection written by an older build: drop the index, then
      // re-run the initializer the writer paths call on every mutation/rebuild.
      db.exec("DROP INDEX IF EXISTS idx_memory_current_category_status");
      assert.equal(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_current_category_status'").get(),
        undefined,
      );
      initializeMemoryProjectionDb(db);
      assert.ok(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_current_category_status'").get(),
        "initializeMemoryProjectionDb must (re)create the composite index",
      );
    } finally {
      db.close();
    }
  });
});

test("readProjectedMemoryIdsByCategoryStatus filters on category and status", async () => {
  await withProjectedStore(async (memoryDir, storage) => {
    const activeRule = await storage.writeMemory("rule", "active rule memory", { source: "test" });
    const activeFact = await storage.writeMemory("fact", "active fact memory", { source: "test" });
    const archivedRule = await storage.writeMemory("rule", "archived rule memory", { source: "test" });
    await storage.updateMemoryFrontmatter(archivedRule.id, { status: "archived" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    const rows = readProjectedMemoryIdsByCategoryStatus(memoryDir, "rule", ["active"]);
    assert.ok(rows, "projection must be readable");
    assert.deepEqual(rows.map((row) => row.memoryId), [activeRule.id]);
    assert.equal(rows[0]?.status, "active");
    assert.equal(rows[0]?.path, (await storage.getMemoryById(activeRule.id))?.path);
    assert.equal(rows.some((row) => row.memoryId === activeFact.id), false);

    const allRules = readProjectedMemoryIdsByCategoryStatus(memoryDir, "rule");
    assert.ok(allRules);
    assert.deepEqual(
      allRules.map((row) => row.memoryId).sort(),
      [activeRule.id, archivedRule.id].sort(),
      "omitting statuses lists every rule row, archived included",
    );

    const archived = readProjectedMemoryIdsByCategoryStatus(memoryDir, "rule", ["archived"]);
    assert.deepEqual(archived?.map((row) => row.memoryId), [archivedRule.id]);
  });
});

test("readProjectedMemoryIdsByCategoryStatus returns null when there is no projection", async () => {
  await withProjectedStore(async (memoryDir) => {
    assert.equal(readProjectedMemoryIdsByCategoryStatus(memoryDir, "rule", ["active"]), null);
  });
});

test("the category+status lookup is served by the composite index", async () => {
  await withProjectedStore(async (memoryDir, storage) => {
    // Enough rows that the cost-based planner picks the index on any SQLite
    // build: with a single row a full scan is just as cheap, so the plan alone
    // is not a stable signal of the index being chosen.
    for (let i = 0; i < 24; i++) {
      await storage.writeMemory("rule", `plan probe rule ${i}`, { source: "test" });
    }
    for (let i = 0; i < 24; i++) {
      await storage.writeMemory("fact", `plan probe fact ${i}`, { source: "test" });
    }
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    try {
      // SAFETY: EXPLAIN QUERY PLAN rows carry a `detail` column.
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT memory_id, path_rel, status
           FROM memory_current
           WHERE category = ? AND status IN (?, ?, ?, ?, ?)
           ORDER BY memory_id`,
        )
        .all("rule", "active", "pending_review", "rejected", "quarantined", "superseded") as Array<{ detail?: string }>;
      const plan = planRows
        .map((row) => row.detail ?? "")
        .join("\n");
      assert.match(
        plan,
        /USING INDEX idx_memory_current_category_status/,
        `expected the composite index to serve the lookup, got:\n${plan}`,
      );
    } finally {
      db.close();
    }
  });
});
