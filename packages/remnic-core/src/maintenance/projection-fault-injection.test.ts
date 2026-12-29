/**
 * Faults injected into the memory projection: a publish that is locked out, a writer
 * that dies inside a transaction, a file cut short by a partial write, and a
 * write lock that another process keeps.
 *
 * The projection is an index derived from the memory files. Under a fault it
 * may be unavailable or out of date. It must not be served damaged, make its
 * caller throw, or stay broken after the next rebuild.
 */
import assert from "node:assert/strict";
import { existsSync, type PathLike } from "node:fs";
import fs, { mkdir, readdir, stat, truncate, writeFile } from "node:fs/promises";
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
import { projectionBackupRoot } from "./backup-retention.js";
import { projectionPublishTiming } from "./projection-publish.js";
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

test("a publish that is locked out for its whole wait keeps the live projection and leaves nothing behind", async (t) => {
  const { waitMs } = projectionPublishTiming;
  t.after(() => {
    projectionPublishTiming.waitMs = waitMs;
  });
  await withProjection(async (memoryDir, dbPath) => {
    await writeFact(memoryDir, "fact-d");
    const holder = await runSqlInSecondProcess(dbPath, "BEGIN IMMEDIATE");
    projectionPublishTiming.waitMs = 200;
    try {
      await assert.rejects(rebuildMemoryProjection({ memoryDir, dryRun: false }), /stayed locked/);
    } finally {
      await holder.release();
    }

    assert.deepEqual(rows(dbPath, "memory_id"), { values: IDS, integrity: "ok" }, "the live projection is the one from before");
    const staged = (await readdir(path.dirname(dbPath))).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(staged, [], "the staged file is removed");
    const backups = projectionBackupRoot(memoryDir);
    assert.deepEqual(existsSync(backups) ? await readdir(backups) : [], [], "a rebuild that failed leaves no backup");

    projectionPublishTiming.waitMs = waitMs;
    const now = new Date("2026-03-01T00:00:00.250Z");
    const { backupPath } = await rebuildMemoryProjection({ memoryDir, dryRun: false, now });
    assert.ok(backupPath);
    const later = await runSqlInSecondProcess(dbPath, "BEGIN IMMEDIATE");
    projectionPublishTiming.waitMs = 200;
    try {
      const sameSecond = new Date("2026-03-01T00:00:00.750Z");
      await assert.rejects(rebuildMemoryProjection({ memoryDir, dryRun: false, now: sameSecond }), /stayed locked/);
    } finally {
      await later.release();
    }
    const first = { values: IDS, integrity: "ok" };
    assert.deepEqual(rows(backupPath, "memory_id"), first, "the backup of a rebuild from the same second is as it was");
    assert.deepEqual(await readdir(backups), ["20260301T000000Z"], "the rebuild that failed removed its own backup");
    assert.deepEqual(rows(dbPath, "memory_id"), { values: [...IDS, "fact-d"], integrity: "ok" });

    projectionPublishTiming.waitMs = waitMs;
    const again = await rebuildMemoryProjection({ memoryDir, dryRun: false, now });
    assert.ok(again.backupPath);
    assert.deepEqual(rows(again.backupPath, "memory_id").values, [...IDS, "fact-d"]);
    assert.deepEqual(rows(backupPath, "memory_id"), first, "each rebuild from that second has its own backup");
    assert.deepEqual((await readdir(backups)).sort(), ["20260301T000000Z", "20260301T000000Z-1"]);
  });
});

test("a failed backup probe discards the staged projection and leaves the live database readable", async (t) => {
  await withProjection(async (memoryDir, dbPath) => {
    await writeFact(memoryDir, "fact-d");
    const statBeforeFault = fs.stat;
    t.mock.method(fs, "stat", async (file: PathLike) => {
      if (file === dbPath && (await readdir(path.dirname(dbPath))).some((name) => name.includes(".tmp-"))) {
        throw Object.assign(new Error("EIO: i/o error, stat"), { code: "EIO" });
      }
      return statBeforeFault(file);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(rebuildMemoryProjection({ memoryDir, dryRun: false }), { code: "EIO" });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    assert.deepEqual(rows(dbPath, "memory_id"), { values: IDS, integrity: "ok" });
    assert.deepEqual((await readdir(path.dirname(dbPath))).filter((name) => name.includes(".tmp-")), []);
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

test("a connection opened before a rebuild writes to the rebuilt projection and does not damage it", async () => {
  await withProjection(async (memoryDir, dbPath) => {
    // Opened before the rebuild and first used after it.
    const early = openBetterSqlite3(dbPath, { fileMustExist: true });
    try {
      await writeFact(memoryDir, "fact-d");
      await rebuildMemoryProjection({ memoryDir, dryRun: false });
      // The other process leaves a `-wal` that belongs to the rebuilt projection.
      const other = await runSqlInSecondProcess(dbPath, "UPDATE memory_current SET path_valid = 0 WHERE memory_id = 'fact-d'");
      try {
        early.exec("UPDATE memory_current SET entity_ref = 'person-late', preview_text = hex(randomblob(40000)) WHERE memory_id = 'fact-a'");
      } finally {
        await other.release();
      }
    } finally {
      early.close();
    }

    assert.deepEqual(rows(dbPath, "entity_ref"), { values: ["person-late", ENTITY, ENTITY, ENTITY], integrity: "ok" });
    assert.deepEqual(rows(dbPath, "path_valid").values, [1, 1, 1, 0], "both commits are kept");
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
    // Forty tries of 20 ms with 100 ms between them. Without that bound each try waits SQLite's default of 5 s.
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
