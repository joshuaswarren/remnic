import assert from "node:assert/strict";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readProjectedMemoryPaths, readProjectedMemoryStates } from "./memory-projection-batch.js";
import { __setProjectionReadonlyOpenerForTest, getMemoryProjectionPath, readProjectedMemoryState } from "./memory-projection-store.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { StorageManager } from "./storage.js";

test("projection batches return only requested rows and preserve completeness metadata", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-batch-"));
  try {
    assert.equal(readProjectedMemoryStates(memoryDir, ["missing"]), null);
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const source = await storage.writeMemory("fact", "batch source payload", {
      source: "test", tags: ["zeta", "alpha"], entityRef: "person:narwhal", confidence: 0.9,
    });
    const excluded = await storage.writeMemory("fact", "unrequested source payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    const batch = readProjectedMemoryStates(memoryDir, new Set([source.id, "missing"]));
    assert.ok(batch);
    assert.deepEqual([...batch.states.keys()], [source.id]);
    assert.equal(batch.states.has(excluded.id), false);
    assert.deepEqual(batch.states.get(source.id), readProjectedMemoryState(memoryDir, source.id));
    assert.deepEqual(batch.states.get(source.id)?.tags, ["alpha", "zeta"]);
    assert.equal(batch.states.get(source.id)?.preview, "batch source payload");
    assert.equal(batch.complete, true);
    assert.ok(Number.isFinite(Date.parse(batch.rebuiltAt ?? "")));
    assert.deepEqual(readProjectedMemoryStates(memoryDir, []), { ...batch, states: new Map() });

    const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    try {
      const stamp = db.prepare("SELECT value FROM meta WHERE key = 'rebuiltAt'").get() as { value: string };
      assert.equal(batch.rebuiltAt, stamp.value);
      db.prepare("UPDATE meta SET value = 'false' WHERE key = 'complete'").run();
      assert.equal(readProjectedMemoryStates(memoryDir, [source.id])?.complete, false);
      db.prepare("DELETE FROM meta WHERE key IN ('complete', 'rebuiltAt')").run();
      const legacy = readProjectedMemoryStates(memoryDir, [source.id]);
      assert.ok(legacy);
      assert.equal(legacy.complete, false);
      assert.equal(legacy.rebuiltAt, null);
      assert.deepEqual(legacy.states, batch.states);
      db.exec("DROP TABLE memory_current");
      assert.equal(readProjectedMemoryStates(memoryDir, [source.id]), null, "unreadable schema must fall back");
    } finally {
      db.close();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("the projected path census is memoized until the projection database changes", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-census-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const source = await storage.writeMemory("fact", "census payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    const dbPath = getMemoryProjectionPath(memoryDir);
    const settled = new Date(Date.now() - 60_000);
    // Age the database stamp past the timestamp-granularity guard so the memo can engage.
    await utimes(dbPath, settled, settled);

    const first = readProjectedMemoryPaths(memoryDir);
    const state = readProjectedMemoryState(memoryDir, source.id);
    assert.ok(first && state);
    const originalPath = path.resolve(memoryDir, state.pathRel);
    assert.equal(first.has(originalPath), true);

    let opens = 0;
    // SAFETY: the callback is a pass-through to openBetterSqlite3 with the same
    // `(file, options)` call shape the readonly seam holds; the cast only
    // bridges the seam's `typeof openBetterSqlite3` parameter typing, and the
    // restore function returned on the next line puts the previous opener back.
    const restore = __setProjectionReadonlyOpenerForTest(((dbPath: string, options: never) => {
      opens += 1;
      return openBetterSqlite3(dbPath, options);
    }) as never);
    try {
      // An unchanged projection must not be re-opened or re-scanned: the memo
      // answers from the stat signature (the census is hundreds of ms per build
      // on a 100k+ corpus and the harmonic graph rebuilds on every memory write).
      const second = readProjectedMemoryPaths(memoryDir);
      assert.equal(opens, 0);
      assert.equal(second, first, "the memo hands back the same read-only set");

      // A projection change moves the stat signature; the next call rescans once.
      const db = openBetterSqlite3(dbPath);
      try {
        db.prepare("UPDATE memory_current SET path_rel = ? WHERE memory_id = ?")
          .run("facts/2026-12-20/moved.md", source.id);
      } finally {
        db.close();
      }
      // A freshly-written stamp is within one filesystem timestamp tick, so it is
      // not trusted yet: the census re-reads until the stamp settles.
      const fresh = readProjectedMemoryPaths(memoryDir);
      assert.equal(opens, 1);
      assert.equal(fresh?.has(path.resolve(memoryDir, "facts/2026-12-20/moved.md")), true);
      assert.equal(fresh?.has(originalPath), false);
      assert.equal(readProjectedMemoryPaths(memoryDir)?.has(path.resolve(memoryDir, "facts/2026-12-20/moved.md")), true);
      assert.equal(opens, 2, "an unsettled stamp is not memoized");

      await utimes(dbPath, settled, settled);
      const third = readProjectedMemoryPaths(memoryDir);
      assert.equal(opens, 3);
      assert.equal(third?.has(path.resolve(memoryDir, "facts/2026-12-20/moved.md")), true);
      assert.equal(third?.has(originalPath), false);
      assert.equal(readProjectedMemoryPaths(memoryDir), third, "re-memoized at the settled signature");
      assert.equal(opens, 3);
    } finally {
      restore();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("the census memo sees uncheckpointed WAL commits from an open writer", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-census-wal-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const source = await storage.writeMemory("fact", "wal census payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    const state = readProjectedMemoryState(memoryDir, source.id);
    assert.ok(state);
    const originalPath = path.resolve(memoryDir, state.pathRel);

    const writer = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    let opens = 0;
    // SAFETY: the callback passes through to openBetterSqlite3 with the same
    // `(file, options)` call shape the readonly seam holds; the cast only bridges
    // the seam's parameter typing and restore() puts the previous opener back.
    const restore = __setProjectionReadonlyOpenerForTest(((dbPath: string, options: never) => {
      opens += 1;
      return openBetterSqlite3(dbPath, options);
    }) as never);
    try {
      assert.equal(writer.pragma("journal_mode = WAL", { simple: true }), "wal");
      writer.pragma("wal_autocheckpoint = 0");

      const warmed = readProjectedMemoryPaths(memoryDir);
      assert.equal(warmed?.has(originalPath), true);

      // Commit through the still-open writer: with auto-checkpoint off the page
      // lands in -wal and the main database file's stat does not move.
      const movedRel = "facts/2026-12-20/wal-moved.md";
      writer.prepare("UPDATE memory_current SET path_rel = ? WHERE memory_id = ?").run(movedRel, source.id);
      // SAFETY: path_rel is NOT NULL in the projection schema and the row was just updated under
      // this memory_id, so the SELECT returns exactly this row's string path.
      const visible = writer.prepare("SELECT path_rel FROM memory_current WHERE memory_id = ?").get(source.id) as {
        path_rel: string;
      };
      assert.equal(visible.path_rel, movedRel);

      // Before any checkpoint or close: WAL databases bypass the census memo (sidecar
      // stats are not a commit token), so this read re-reads the committed census.
      const after = readProjectedMemoryPaths(memoryDir);
      assert.equal(after?.has(path.resolve(memoryDir, movedRel)), true);
      assert.equal(after?.has(originalPath), false);
      // No change since the last read: a memoized database would answer without an
      // open, but WAL census reads always come from the database.
      assert.equal(readProjectedMemoryPaths(memoryDir)?.has(path.resolve(memoryDir, movedRel)), true);
      assert.equal(opens, 3, "WAL reads open the database; the census memo stays off");
    } finally {
      restore();
      writer.close();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
