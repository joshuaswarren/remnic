/**
 * Faults injected into the memory projection: a publish that fails, a writer
 * that dies inside a transaction, a file cut short by a partial write, and a
 * write lock that another process keeps.
 *
 * The projection is an index derived from the memory files. Under a fault it
 * may be unavailable or out of date. It must not be served damaged, make its
 * caller throw, or stay broken after the next rebuild.
 */
import assert from "node:assert/strict";
import fsSync, { type PathLike } from "node:fs";
import fs, { mkdir, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import { readProjectedMemoryPaths, readProjectedMemoryStates } from "../memory-projection-batch.js";
import { rewriteProjectedEntityReferences } from "../memory-projection-mutations.js";
import { waitingProjectionRowUpdates, whenProjectionRowUpdatesSettled } from "../memory-projection-row-updates.js";
import {
  getMemoryProjectionPath,
  markProjectedMemoryPathInvalid,
  probeProjectionHealth,
} from "../memory-projection-store.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { runSqlInSecondProcess } from "../testing/second-sqlite-process.js";
import { withTempDir } from "../testing/tmp-dir.js";
import { rebuildMemoryProjection } from "./rebuild-memory-projection.js";

const IDS = ["fact-a", "fact-b", "fact-c"];
const ENTITY = "person-alice";

async function writeFact(memoryDir: string, id: string): Promise<void> {
  const dir = path.join(memoryDir, "facts", "2026-01-01");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${id}.md`), [
    "---",
    `id: ${id}`,
    "category: fact",
    "confidence: 0.8",
    "created: 2026-01-01T00:00:00.000Z",
    "updated: 2026-01-02T00:00:00.000Z",
    "status: active",
    "source: test",
    `entityRef: ${ENTITY}`,
    "---",
    "",
    `${id} body`,
    "",
  ].join("\n"));
}

/** A store with three facts and a projection built from them. */
async function withProjection(run: (memoryDir: string, dbPath: string) => Promise<void>): Promise<void> {
  await withTempDir(async (memoryDir) => {
    for (const id of IDS) await writeFact(memoryDir, id);
    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    await run(memoryDir, getMemoryProjectionPath(memoryDir));
  }, "remnic-projection-faults-");
}

/** One column of every row, read straight from the file, with the result of SQLite's own check. */
function rows(dbPath: string, column: "memory_id" | "entity_ref" | "path_valid") {
  const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    return {
      values: db.prepare(`SELECT ${column} FROM memory_current ORDER BY memory_id`).pluck().all(),
      integrity: db.pragma("integrity_check", { simple: true }),
    };
  } finally {
    db.close();
  }
}

/** The entity reference each reader-visible row carries, or null when the projection gave no answer. */
function visibleEntityRefs(memoryDir: string): Array<string | undefined> | null {
  const batch = readProjectedMemoryStates(memoryDir, IDS);
  return batch && IDS.map((id) => batch.states.get(id)?.entityRef);
}

test("a publish that fails at the rename keeps the live projection and leaves no staged file", async (t) => {
  await withProjection(async (memoryDir, dbPath) => {
    await writeFact(memoryDir, "fact-d");
    // The publish may rename with either call, so both fail for the projection's path.
    const refuse = (to: PathLike) => {
      if (to === dbPath) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
    };
    const rename: (from: PathLike, to: PathLike) => Promise<void> = fs.rename;
    const renameSync: (from: PathLike, to: PathLike) => void = fsSync.renameSync;
    t.mock.method(fs, "rename", async (from: PathLike, to: PathLike) => {
      refuse(to);
      return rename(from, to);
    });
    t.mock.method(fsSync, "renameSync", (from: PathLike, to: PathLike) => {
      refuse(to);
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    await assert.rejects(rebuildMemoryProjection({ memoryDir, dryRun: false }), { code: "EIO" });

    assert.deepEqual(rows(dbPath, "memory_id"), { values: IDS, integrity: "ok" }, "the live projection is the one from before");
    const staged = (await readdir(path.dirname(dbPath))).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(staged, [], "the staged file is removed");

    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    assert.deepEqual(rows(dbPath, "memory_id"), { values: [...IDS, "fact-d"], integrity: "ok" });
  });
});

test("a writer killed inside a transaction never shows its rows, and the next write recovers the file", async () => {
  await withProjection(async (memoryDir, dbPath) => {
    // The small cache makes the transaction write pages into the file before it commits.
    const writer = await runSqlInSecondProcess(
      dbPath,
      "PRAGMA cache_size = 10; BEGIN; UPDATE memory_current SET entity_ref = 'person-ghost', preview_text = hex(randomblob(40000));",
    );
    await writer.kill();
    const journals = await Promise.all(["-journal", "-wal"].map((suffix) => stat(dbPath + suffix).then((file) => file.size, () => 0)));
    assert.ok(journals.some((size) => size > 0), "the dead writer left its journal behind");

    // A reader cannot repair the file. It may give no answer, but not the dead writer's rows.
    const whileDamaged = visibleEntityRefs(memoryDir);
    if (whileDamaged !== null) assert.deepEqual(whileDamaged, [ENTITY, ENTITY, ENTITY]);
    const paths = await readProjectedMemoryPaths(memoryDir);
    if (paths !== null) assert.equal(paths.size, IDS.length);

    markProjectedMemoryPathInvalid(memoryDir, "fact-a");

    assert.deepEqual(visibleEntityRefs(memoryDir), [ENTITY, ENTITY, ENTITY], "the unfinished transaction is rolled back");
    assert.deepEqual(rows(dbPath, "path_valid"), { values: [0, 1, 1], integrity: "ok" }, "the write that recovered the file landed");
  });
});

test("a connection opened before a rebuild cannot damage the rebuilt projection", async () => {
  await withProjection(async (memoryDir, dbPath) => {
    // Opened before the rebuild and first used after it, so it holds the file that was replaced.
    const early = openBetterSqlite3(dbPath, { fileMustExist: true });
    try {
      await writeFact(memoryDir, "fact-d");
      await rebuildMemoryProjection({ memoryDir, dryRun: false });
      try {
        early.exec("UPDATE memory_current SET entity_ref = 'person-ghost', preview_text = hex(randomblob(40000))");
      } catch {
        // SQLite may refuse the write. Under WAL it may also accept it: the
        // stale handle's first post-swap write recreates `<db>-wal` by name,
        // and its foreign frames then sit beside the swapped-in file.
      }
    } finally {
      early.close();
    }

    // The published file must never serve the stale writer's rows. Accepted
    // foreign frames stay inside the recreated sidecar and their size makes
    // replay fail loudly — readers either get exactly the published rows or
    // a corruption error, never silent ghost data.
    const expected = { values: [ENTITY, ENTITY, ENTITY, ENTITY], integrity: "ok" };
    try {
      assert.deepEqual(rows(dbPath, "entity_ref"), expected);
    } catch (error) {
      // SAFETY: caught values from better-sqlite3 are Error-shaped with an optional
      // `code` field; the union type only reads those two members.
      assert.match(
        (error as { code?: string; message?: string }).code ?? String((error as Error).message),
        /SQLITE_CORRUPT|SQLITE_NOTADB|malformed/,
        "foreign-frame damage must fail loudly, not serve wrong rows",
      );
    }

    // Whatever the stale handle left behind lives only in the sidecar it
    // recreated: dropping the journal files leaves the swapped-in file whole.
    for (const suffix of ["-journal", "-wal", "-shm"]) await rm(`${dbPath}${suffix}`, { force: true });
    assert.deepEqual(rows(dbPath, "entity_ref"), expected);
    assert.equal(probeProjectionHealth(memoryDir).state, "openable");
  });
});

for (const [name, keep] of [["half of its bytes", 0.5], ["no bytes at all", 0]] as const) {
  test(`a projection left with ${name} is reported, not served, and replaced by a rebuild`, async () => {
    await withProjection(async (memoryDir, dbPath) => {
      await truncate(dbPath, Math.floor((await stat(dbPath)).size * keep));

      assert.equal(readProjectedMemoryStates(memoryDir, IDS), null);
      assert.equal(await readProjectedMemoryPaths(memoryDir), null);
      assert.equal(probeProjectionHealth(memoryDir).state, "present-but-invalid");
      assert.doesNotThrow(() => markProjectedMemoryPathInvalid(memoryDir, "fact-a"));

      await rebuildMemoryProjection({ memoryDir, dryRun: false });

      assert.deepEqual(rows(dbPath, "memory_id"), { values: IDS, integrity: "ok" });
      assert.equal(probeProjectionHealth(memoryDir).state, "openable");
      assert.equal(readProjectedMemoryStates(memoryDir, IDS)?.states.size, IDS.length);
    });
  });
}

test("an entity rename gives up within its retries while another process holds the write lock, and lands afterwards", async () => {
  await withProjection(async (memoryDir, dbPath) => {
    const holder = await runSqlInSecondProcess(dbPath, "BEGIN IMMEDIATE");
    const started = performance.now();
    try {
      await assert.rejects(rewriteProjectedEntityReferences(memoryDir, { [ENTITY]: "person-alicia" }), /database is locked/);
    } finally {
      await holder.release();
    }
    // Four tries of 100 ms with 100 ms between them. Without that bound each try waits SQLite's default of 5 s.
    const waited = performance.now() - started;
    assert.ok(waited < 10_000, `gave up after ${Math.round(waited)} ms`);
    assert.deepEqual(rows(dbPath, "entity_ref").values, [ENTITY, ENTITY, ENTITY], "a rename that failed changed nothing");

    await rewriteProjectedEntityReferences(memoryDir, { [ENTITY]: "person-alicia" });
    assert.deepEqual(rows(dbPath, "entity_ref"), { values: ["person-alicia", "person-alicia", "person-alicia"], integrity: "ok" });
  });
});

test("a path update does not throw while another process holds the write lock, and lands after the release", async () => {
  await withProjection(async (memoryDir, dbPath) => {
    const holder = await runSqlInSecondProcess(dbPath, "BEGIN IMMEDIATE");
    try {
      // The memory file has already moved when this runs, so a locked index must not fail the move.
      assert.doesNotThrow(() => markProjectedMemoryPathInvalid(memoryDir, "fact-b"));
      assert.equal(waitingProjectionRowUpdates(), 1, "the update waits for the lock");
    } finally {
      await holder.release();
    }
    await whenProjectionRowUpdatesSettled();
    assert.deepEqual(rows(dbPath, "path_valid"), { values: [1, 0, 1], integrity: "ok" });
  });
});
