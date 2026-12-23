/**
 * Crash recovery for the projection rebuild swap.
 *
 * In-place projection writers use a rollback journal, so a crash mid-commit
 * leaves a hot `-journal` beside the database. Readonly readers cannot roll it
 * back, and a rename does not move it: left alone, the next read-write open
 * replays the old file's pages into the rebuilt one.
 */
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initLogger } from "../logger.js";
import {
  getMemoryProjectionPath,
  initializeMemoryProjectionDb,
  openProjectionReadonly,
} from "../memory-projection-store.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { rebuildMemoryProjection } from "./rebuild-memory-projection.js";

const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const FILLER_ROWS = 2000;
const COMMITTED_VALUE = "a".repeat(400);
const MEMORY_IDS_SQL = "SELECT memory_id FROM memory_current ORDER BY memory_id";

/** Leaves what a writer leaves when it dies mid-commit: torn pages plus a hot journal. */
async function crashWriteInPlace(dbPath: string): Promise<void> {
  const imageDir = await mkdtemp(path.join(os.tmpdir(), "remnic-crash-image-"));
  try {
    await mkdir(path.dirname(dbPath), { recursive: true });
    const db = openBetterSqlite3(dbPath);
    try {
      initializeMemoryProjectionDb(db);
      // The fixture simulates a legacy store: initialize promotes to WAL, but
      // a hot `-journal` only exists under rollback-journal mode.
      db.pragma("journal_mode = delete");
      const insert = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
      db.transaction(() => {
        for (let i = 0; i < FILLER_ROWS; i += 1) insert.run(`filler-${i}`, COMMITTED_VALUE);
      })();
      // A small cache makes the next transaction write pages into the file before it commits.
      db.pragma("cache_size = 10");
      db.exec("BEGIN");
      db.prepare("UPDATE meta SET value = ? WHERE key LIKE 'filler-%'").run("b".repeat(800));
      const journal = await readFile(`${dbPath}-journal`);
      assert.deepEqual(journal.subarray(0, JOURNAL_MAGIC.length), JOURNAL_MAGIC, "fixture journal is hot");
      await copyFile(dbPath, path.join(imageDir, "db"));
      await copyFile(`${dbPath}-journal`, path.join(imageDir, "journal"));
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
    await copyFile(path.join(imageDir, "db"), dbPath);
    await copyFile(path.join(imageDir, "journal"), `${dbPath}-journal`);
  } finally {
    await rm(imageDir, { recursive: true, force: true });
  }
}

async function writeFact(memoryDir: string, id: string, updated: string): Promise<void> {
  const dir = path.join(memoryDir, "facts", "2026-01-01");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${id}.md`), [
    "---",
    `id: ${id}`,
    "category: fact",
    "confidence: 0.8",
    "created: 2026-01-01T00:00:00.000Z",
    `updated: ${updated}`,
    "status: active",
    "source: test",
    "---",
    "",
    `${id} body`,
    "",
  ].join("\n"));
}

function assertProjectionIntact(memoryDir: string, expectedIds: string[]): void {
  const reader = openProjectionReadonly(memoryDir);
  assert.ok(reader, "projection opens");
  try {
    assert.deepEqual(reader.prepare(MEMORY_IDS_SQL).pluck().all(), expectedIds);
  } finally {
    reader.close();
  }
  // A read-write open replays any hot journal it finds beside the file.
  const writer = openBetterSqlite3(getMemoryProjectionPath(memoryDir), { fileMustExist: true });
  try {
    assert.equal(writer.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(writer.prepare(MEMORY_IDS_SQL).pluck().all(), expectedIds);
  } finally {
    writer.close();
  }
}

async function withMemoryDir(run: (memoryDir: string) => Promise<void>): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-projection-hot-journal-"));
  try {
    await run(memoryDir);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

test("rebuild after a crashed in-place write keeps the new projection and backs up the committed state", async () => {
  await withMemoryDir(async (memoryDir) => {
    await crashWriteInPlace(getMemoryProjectionPath(memoryDir));
    await writeFact(memoryDir, "fact-new", "2026-01-02T00:00:00.000Z");

    const result = await rebuildMemoryProjection({ memoryDir, dryRun: false });

    assertProjectionIntact(memoryDir, ["fact-new"]);
    assert.ok(result.backupPath, "old projection is backed up");
    const backup = openBetterSqlite3(result.backupPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(backup.pragma("integrity_check", { simple: true }), "ok");
      const values = backup.prepare("SELECT DISTINCT value FROM meta WHERE key LIKE 'filler-%'").pluck().all();
      assert.deepEqual(values, [COMMITTED_VALUE]);
    } finally {
      backup.close();
    }
  });
});

test("rebuild after the projection file was deleted ignores the orphaned journal", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await crashWriteInPlace(dbPath);
    await rm(dbPath);
    await writeFact(memoryDir, "fact-new", "2026-01-02T00:00:00.000Z");

    await rebuildMemoryProjection({ memoryDir, dryRun: false });

    assertProjectionIntact(memoryDir, ["fact-new"]);
  });
});

test("scoped rebuild after a crashed in-place write keeps the rows outside its scope", async () => {
  await withMemoryDir(async (memoryDir) => {
    await writeFact(memoryDir, "fact-old", "2026-01-02T00:00:00.000Z");
    await writeFact(memoryDir, "fact-recent", "2026-03-02T00:00:00.000Z");
    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    await crashWriteInPlace(getMemoryProjectionPath(memoryDir));

    await rebuildMemoryProjection({ memoryDir, dryRun: false, updatedAfter: "2026-02-01T00:00:00.000Z" });

    assertProjectionIntact(memoryDir, ["fact-old", "fact-recent"]);
  });
});

test("rebuild warns and still replaces a projection file it cannot open as a database", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    await writeFile(dbPath, "not a sqlite database\n".repeat(256));
    await writeFact(memoryDir, "fact-new", "2026-01-02T00:00:00.000Z");
    const warnings: string[] = [];
    initLogger({ info() {}, warn: (msg) => warnings.push(msg), error() {}, debug() {} }, false, { timestamps: false });
    try {
      await rebuildMemoryProjection({ memoryDir, dryRun: false });
    } finally {
      initLogger({ info() {}, warn() {}, error() {}, debug() {} }, false);
    }

    assert.ok(
      warnings.some((msg) => msg.includes("could not settle the live journal")),
      `settle failure is reported: ${JSON.stringify(warnings)}`,
    );
    assertProjectionIntact(memoryDir, ["fact-new"]);
  });
});
