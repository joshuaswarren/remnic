import assert from "node:assert/strict";
import { renameSync, symlinkSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  __forgetProjectedPathCensusesForTest,
  readProjectedMemoryPaths,
  readProjectedMemoryStates,
  readProjectedMemoryStatesInSlices,
} from "./memory-projection-batch.js";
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
    // The memo keys on file stamps, which are only commit proxies under a
    // rollback journal — this exercises the legacy-mode path (with WAL files
    // present the memo also keys on the WAL index header).
    const modePin = openBetterSqlite3(dbPath, { fileMustExist: true });
    try {
      modePin.pragma("journal_mode = delete");
    } finally {
      modePin.close();
    }
    const settled = new Date(Date.now() - 60_000);
    // Age the database stamp past the timestamp-granularity guard so the memo can engage.
    await utimes(dbPath, settled, settled);

    const first = await readProjectedMemoryPaths(memoryDir);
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
      const second = await readProjectedMemoryPaths(memoryDir);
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
      const fresh = await readProjectedMemoryPaths(memoryDir);
      assert.equal(opens, 1);
      assert.equal(fresh?.has(path.resolve(memoryDir, "facts/2026-12-20/moved.md")), true);
      assert.equal(fresh?.has(originalPath), false);
      assert.equal((await readProjectedMemoryPaths(memoryDir))?.has(path.resolve(memoryDir, "facts/2026-12-20/moved.md")), true);
      assert.equal(opens, 2, "an unsettled stamp is not memoized");

      await utimes(dbPath, settled, settled);
      const third = await readProjectedMemoryPaths(memoryDir);
      assert.equal(opens, 3);
      assert.equal(third?.has(path.resolve(memoryDir, "facts/2026-12-20/moved.md")), true);
      assert.equal(third?.has(originalPath), false);
      assert.equal(await readProjectedMemoryPaths(memoryDir), third, "re-memoized at the settled signature");
      assert.equal(opens, 3);
    } finally {
      restore();
      __forgetProjectedPathCensusesForTest();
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

      const warmed = await readProjectedMemoryPaths(memoryDir);
      assert.equal(warmed?.has(originalPath), true);
      assert.equal(await readProjectedMemoryPaths(memoryDir), warmed);
      assert.equal(opens, 1, "an unchanged WAL projection is not opened again");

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

      // Before any checkpoint or close: the commit changed the WAL index header,
      // so the memo no longer matches and the row is read again.
      const after = await readProjectedMemoryPaths(memoryDir);
      assert.equal(after?.has(path.resolve(memoryDir, movedRel)), true);
      assert.equal(after?.has(originalPath), false);
      assert.equal(opens, 2);
      // No commit since: the memo answers with the same set and the database is not opened again.
      assert.equal(await readProjectedMemoryPaths(memoryDir), after, "the WAL memo hands back the same read-only set");
      assert.equal(opens, 2, "an unchanged WAL projection is not opened again");
    } finally {
      restore();
      writer.close();
      __forgetProjectedPathCensusesForTest();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a rebuild replaces the projection after the census has read it", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-census-rebuild-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await storage.writeMemory("fact", "first census payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    assert.equal((await readProjectedMemoryPaths(memoryDir))?.size, 1);

    await storage.writeMemory("fact", "second census payload", { source: "test" });
    // The swap needs every other connection closed. A connection kept by the
    // census made this wait 30 s and then fail.
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    assert.equal((await readProjectedMemoryPaths(memoryDir))?.size, 2);
  } finally {
    __forgetProjectedPathCensusesForTest();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a WAL projection that nobody has open is read once", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-census-idle-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await storage.writeMemory("fact", "idle census payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });

    let opens = 0;
    // SAFETY: the callback passes through to openBetterSqlite3 with the same
    // `(file, options)` call shape the readonly seam holds; the cast only bridges
    // the seam's parameter typing and restore() puts the previous opener back.
    const restore = __setProjectionReadonlyOpenerForTest(((dbPath: string, options: never) => {
      opens += 1;
      return openBetterSqlite3(dbPath, options);
    }) as never);
    try {
      const first = await readProjectedMemoryPaths(memoryDir);
      assert.equal(first?.size, 1);
      assert.equal(await readProjectedMemoryPaths(memoryDir), first);
      assert.equal(opens, 1);
    } finally {
      restore();
      __forgetProjectedPathCensusesForTest();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

// Windows does not replace an open file, so there this order of events cannot happen.
const openFileCanBeReplaced = { skip: process.platform === "win32" };

test("a census of a file that was replaced right after the open is not kept", openFileCanBeReplaced, async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-census-replaced-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const source = await storage.writeMemory("fact", "replaced census payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    const state = readProjectedMemoryState(memoryDir, source.id);
    assert.ok(state);
    const originalPath = path.resolve(memoryDir, state.pathRel);
    const movedRel = "facts/2026-12-20/moved-by-rebuild.md";

    const live = getMemoryProjectionPath(memoryDir);
    const staged = `${live}.staged`;
    await copyFile(live, staged);
    const rebuilt = openBetterSqlite3(staged);
    rebuilt.prepare("UPDATE memory_current SET path_rel = ? WHERE memory_id = ?").run(movedRel, source.id);
    rebuilt.close();
    // Old enough for its timestamp to be trusted, as after a wait for other connections.
    const longAgo = new Date("2026-01-01T00:00:00Z");
    await utimes(staged, longAgo, longAgo);

    let opens = 0;
    // SAFETY: the callback opens the file with the `(file, options)` it was given;
    // the cast only bridges the seam's parameter typing.
    const restore = __setProjectionReadonlyOpenerForTest(((dbPath: string, options: never) => {
      const db = openBetterSqlite3(dbPath, options);
      opens += 1;
      if (opens === 1) renameSync(staged, live);
      return db;
    }) as never);
    try {
      const replaced = await readProjectedMemoryPaths(memoryDir);
      assert.equal(replaced?.has(originalPath), true, "the first read has to see the old file for this test to mean anything");
      const next = await readProjectedMemoryPaths(memoryDir);
      assert.equal(next?.has(path.resolve(memoryDir, movedRel)), true, "the old list was kept for the new file");
      assert.equal(next?.has(originalPath), false);
    } finally {
      restore();
      __forgetProjectedPathCensusesForTest();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a commit that lands while the census scans is read again by the next call", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-census-race-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const source = await storage.writeMemory("fact", "race census payload", { source: "test" });
    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    const state = readProjectedMemoryState(memoryDir, source.id);
    assert.ok(state);
    const originalPath = path.resolve(memoryDir, state.pathRel);
    const movedRel = "facts/2026-12-20/moved-during-scan.md";

    const writer = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    try {
      // The scan of a small table runs inside the call below. This microtask is
      // queued first, so it runs after that scan and before the census checks
      // whether the projection changed meanwhile.
      queueMicrotask(() => {
        writer.prepare("UPDATE memory_current SET path_rel = ? WHERE memory_id = ?").run(movedRel, source.id);
      });
      const scanned = await readProjectedMemoryPaths(memoryDir);
      assert.equal(scanned?.has(originalPath), true, "the commit has to land after the scan for this test to mean anything");

      const next = await readProjectedMemoryPaths(memoryDir);
      assert.equal(next?.has(path.resolve(memoryDir, movedRel)), true, "the scan that the commit overtook was not kept");
      assert.equal(next?.has(originalPath), false);
    } finally {
      writer.close();
      __forgetProjectedPathCensusesForTest();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("large projection reads let other work run in between and still return every row", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-slices-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const source = await storage.writeMemory("fact", "slice source payload", { source: "test" });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  // SAFETY: every table_info row has a text `name` column.
  const columns = (db.prepare("PRAGMA table_info(memory_current)").all() as Array<{ name: string }>).map((column) => column.name);
  const values = columns.map((name) =>
    name === "memory_id" ? "'row-' || n.value" : name === "path_rel" ? "'facts/2026-01-01/row-' || n.value || '.md'" : `c.${name}`);
  db.prepare(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 5000)
    INSERT INTO memory_current (${columns.join(", ")}) SELECT ${values.join(", ")} FROM n, memory_current c WHERE c.memory_id = ?`).run(source.id);
  db.close();

  // Every look at the clock is 10 ms later, so each slice is over as soon as it is checked.
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 10));
  let turns = 0;
  let counting = true;
  const count = () => {
    turns += 1;
    if (counting) setImmediate(count);
  };
  // Also after a failed assertion, or the worker would never exit.
  t.after(() => {
    counting = false;
  });
  setImmediate(count);

  const ids = [source.id, "missing", ...Array.from({ length: 5000 }, (_, i) => `row-${i + 1}`)];
  const sliced = await readProjectedMemoryStatesInSlices(memoryDir, ids);
  assert.ok(turns >= 5, `other work ran ${turns} times during the state read`);
  assert.equal(sliced?.states.size, 5001);
  assert.deepEqual(sliced, readProjectedMemoryStates(memoryDir, ids));

  turns = 0;
  const paths = await readProjectedMemoryPaths(memoryDir);
  assert.ok(turns >= 1, `other work ran ${turns} times during the path read`);
  assert.equal(paths?.size, 5001);
  assert.ok(paths?.has(path.resolve(memoryDir, "facts/2026-01-01/row-5000.md")));
  counting = false;

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readProjectedMemoryStatesInSlices(memoryDir, ids, controller.signal), { name: "AbortError" });
});

test("a folder swapped for a link to the outside during a pause is not trusted afterwards", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "remnic-projection-swap-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const memoryDir = path.join(base, "memory");
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const source = await storage.writeMemory("fact", "swap source payload", { source: "test" });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const day = path.join(memoryDir, "facts", "2026-01-01");
  await mkdir(day, { recursive: true });
  await mkdir(path.join(base, "outside"));
  const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  // SAFETY: every table_info row has a text `name` column.
  const columns = (db.prepare("PRAGMA table_info(memory_current)").all() as Array<{ name: string }>).map((column) => column.name);
  const values = columns.map((name) => (name === "memory_id" ? "?" : name === "path_rel" ? "?" : name));
  const copy = db.prepare(`INSERT INTO memory_current (${columns.join(", ")}) SELECT ${values.join(", ")} FROM memory_current WHERE memory_id = ?`);
  for (const id of ["early", "late"]) {
    copy.run(...(columns.indexOf("memory_id") < columns.indexOf("path_rel") ? [id, `facts/2026-01-01/${id}.md`] : [`facts/2026-01-01/${id}.md`, id]), source.id);
    await writeFile(path.join(day, `${id}.md`), "x");
    await writeFile(path.join(base, "outside", `${id}.md`), "x");
  }
  db.close();

  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 10));
  // The first chunk ends with `early`; the swap happens in the pause before `late`.
  const ids = [...Array.from({ length: 499 }, (_, i) => `absent-${i}`), "early", "late"];
  setImmediate(() => {
    renameSync(day, `${day}-moved`);
    symlinkSync(path.join(base, "outside"), day);
  });
  const batch = await readProjectedMemoryStatesInSlices(memoryDir, ids);
  assert.equal(batch?.states.has("early"), true);
  assert.equal(batch?.states.has("late"), false, "the swapped folder leads outside the memory dir");
});

test("the path list resolves unusual relative paths like path.resolve", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-odd-paths-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const source = await storage.writeMemory("fact", "odd path payload", { source: "test" });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  for (const relative of ["facts/a.md", "./facts/b.md", "facts//c.md", "facts/./d.md", "facts/x/../e.md", "../f.md", "facts/..g.md", "facts/h.md/", ".hidden/i.md", "/j.md", "facts/new\nline.md"]) {
    const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    db.prepare("UPDATE memory_current SET path_rel = ? WHERE memory_id = ?").run(relative, source.id);
    db.close();
    assert.deepEqual([...((await readProjectedMemoryPaths(memoryDir)) ?? [])], [path.resolve(memoryDir, relative)], relative);
  }
});
