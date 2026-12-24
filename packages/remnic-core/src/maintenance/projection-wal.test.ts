/**
 * WAL mode for the memory projection.
 *
 * The projection used to run with a rollback journal: a writer holding the
 * database lock froze every read, and every read runs synchronously on the
 * daemon's main thread — a writer-held lock froze the whole daemon. Under WAL
 * a reader gets a snapshot and never waits on a writer's commit.
 *
 * The swap protocol changes with the journal kind: `-wal`/`-shm` sidecars must
 * be checkpointed and removed before the rebuilt file is renamed over the live
 * one, or the old file's frames would be replayed into the new database.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  getMemoryProjectionPath,
  initializeMemoryProjectionDb,
  openProjectionReadonly,
} from "../memory-projection-store.js";
import { openBetterSqlite3, type BetterSqlite3Database } from "../runtime/better-sqlite.js";
import { settleProjectionJournal } from "./projection-journal.js";
import { rebuildMemoryProjection } from "./rebuild-memory-projection.js";

const MEMORY_IDS_SQL = "SELECT memory_id FROM memory_current ORDER BY memory_id";
const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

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

async function withMemoryDir(run: (memoryDir: string) => Promise<void>): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-projection-wal-"));
  try {
    await run(memoryDir);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

/**
 * Holds a transaction open on the projection in a second process — the shape
 * of the freeze a process writing to the projection caused while the store ran
 * a rollback journal. Prints "locked" once the transaction is held; exits
 * after holdMs.
 */
function spawnLockHolder(dbPath: string, begin: "IMMEDIATE" | "EXCLUSIVE", holdMs: number) {
  const code = `
    import Database from "better-sqlite3";
    const db = new Database(${JSON.stringify(dbPath)});
    db.exec("BEGIN ${begin}");
    ${begin === "IMMEDIATE" ? "db.prepare(\"INSERT INTO meta(key, value) VALUES ('pending', 'uncommitted')\").run();" : ""}
    console.log("locked");
    setTimeout(() => { try { db.exec("ROLLBACK"); } catch {} db.close(); process.exit(0); }, ${holdMs});
  `;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", code],
    { cwd: PACKAGE_ROOT, stdio: ["ignore", "pipe", "inherit"], env: process.env },
  );
  return new Promise<typeof child>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("locked")) resolve(child);
    });
    child.once("exit", () => reject(new Error("lock holder exited before locking")));
  });
}

test("initializeMemoryProjectionDb promotes the projection to WAL", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    const db = openBetterSqlite3(dbPath);
    try {
      initializeMemoryProjectionDb(db);
      assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
    } finally {
      db.close();
    }
    const reader = openProjectionReadonly(memoryDir);
    assert.ok(reader, "WAL projection opens readonly with no sidecars");
    try {
      assert.equal(reader.pragma("journal_mode", { simple: true }), "wal");
    } finally {
      reader.close();
    }
  });
});

test("rollback journal: a read blocks while a writer in another process holds the lock", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    const setup = openBetterSqlite3(dbPath);
    try {
      initializeMemoryProjectionDb(setup);
      // Legacy store shape: the freeze happened on rollback-journal files.
      setup.pragma("journal_mode = delete");
      setup.prepare("INSERT INTO meta(key, value) VALUES ('seed', 'committed')").run();
    } finally {
      setup.close();
    }

    const child = await spawnLockHolder(dbPath, "EXCLUSIVE", 1500);
    try {
      const reader = openBetterSqlite3(dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 200,
      });
      try {
        assert.throws(
          () => reader.prepare("SELECT key FROM meta").all(),
          /database is locked/i,
          "reader gives up on a writer-held lock",
        );
      } finally {
        reader.close();
      }
    } finally {
      child.kill();
    }
  });
});

test("WAL: a read returns the committed snapshot while a writer holds an open write transaction", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    const setup = openBetterSqlite3(dbPath);
    try {
      initializeMemoryProjectionDb(setup);
      setup.prepare("INSERT INTO meta(key, value) VALUES ('seed', 'committed')").run();
    } finally {
      setup.close();
    }

    const child = await spawnLockHolder(dbPath, "IMMEDIATE", 1500);
    try {
      const started = Date.now();
      const reader = openBetterSqlite3(dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 200,
      });
      try {
        const keys = reader.prepare("SELECT key FROM meta ORDER BY key").pluck().all();
        assert.deepEqual(
          keys,
          ["schemaVersion", "seed"],
          "reader sees the committed snapshot, not the open write",
        );
        assert.ok(Date.now() - started < 1000, "reader did not wait out the writer");
      } finally {
        reader.close();
      }
    } finally {
      child.kill();
    }
  });
});

test("rebuild over a WAL projection with live sidecars leaves a clean swapped file", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await writeFact(memoryDir, "fact-old", "2026-01-02T00:00:00.000Z");
    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    const modeCheck = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(
        modeCheck.pragma("journal_mode", { simple: true }),
        "wal",
        "rebuilt projection is WAL",
      );
    } finally {
      modeCheck.close();
    }

    // Grow a live `-wal`/`-shm`: the open writer keeps the sidecars alive, so
    // the swap must checkpoint them away rather than leaving them beside the
    // renamed file.
    let writer: BetterSqlite3Database | undefined = openBetterSqlite3(dbPath, { fileMustExist: true });
    try {
      writer.prepare("INSERT INTO meta(key, value) VALUES ('inplace', 'wal-only')").run();
      assert.ok(existsSync(`${dbPath}-wal`), "fixture leaves a live -wal");

      await writeFact(memoryDir, "fact-new", "2026-01-03T00:00:00.000Z");
      const result = await rebuildMemoryProjection({ memoryDir, dryRun: false });
      writer.close();
      writer = undefined;

      assert.ok(!existsSync(`${dbPath}-wal`), "no stale -wal beside the swapped file");
      assert.ok(!existsSync(`${dbPath}-shm`), "no stale -shm beside the swapped file");
      const reader = openProjectionReadonly(memoryDir);
      assert.ok(reader, "swapped projection opens readonly");
      try {
        assert.deepEqual(reader.prepare(MEMORY_IDS_SQL).pluck().all(), ["fact-new", "fact-old"]);
      } finally {
        reader.close();
      }
      // The checkpoint during settle folded the in-place write into the main
      // file, so the backup copy carries it too.
      assert.ok(result.backupPath, "old projection is backed up");
      const backup = openBetterSqlite3(result.backupPath, { readonly: true, fileMustExist: true });
      try {
        assert.equal(
          backup.prepare("SELECT value FROM meta WHERE key = 'inplace'").pluck().get(),
          "wal-only",
        );
      } finally {
        backup.close();
      }
    } finally {
      writer?.close();
    }
  });
});

test("settling a projection that is in use loses no commit of either process", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    const setup = openBetterSqlite3(dbPath);
    initializeMemoryProjectionDb(setup);
    setup.close();

    // The daemon keeps one readonly connection for its path census.
    const census = openProjectionReadonly(memoryDir);
    assert.ok(census);
    const keys = () => {
      const reader = openProjectionReadonly(memoryDir);
      assert.ok(reader);
      try {
        return reader.prepare("SELECT key FROM meta WHERE key LIKE 'from-%' ORDER BY key").pluck().all();
      } finally {
        reader.close();
      }
    };
    const insert = "INSERT INTO meta(key, value) VALUES (?, 'committed')";
    try {
      census.prepare("SELECT count(*) FROM meta").get();
      // A rebuild settles the journal when it starts, long before its swap.
      await settleProjectionJournal(dbPath);
      for (const round of [1, 2]) {
        const here = openBetterSqlite3(dbPath, { fileMustExist: true });
        here.prepare(insert).run(`from-daemon-${round}`);
        here.close();
        const code = `
          import Database from "better-sqlite3";
          const db = new Database(${JSON.stringify(dbPath)});
          db.prepare(${JSON.stringify(insert)}).run("from-worker-${round}");
          db.close();
        `;
        const worker = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: PACKAGE_ROOT, encoding: "utf8" });
        assert.equal(worker.status, 0, worker.stderr);
      }
      assert.deepEqual(keys(), ["from-daemon-1", "from-daemon-2", "from-worker-1", "from-worker-2"]);
      // The held-open census connection must see every commit too — this
      // catches a stale -shm view on the holder directly, not only through
      // freshly opened readers or the checkpoint that runs when it closes.
      assert.deepEqual(
        census.prepare("SELECT key FROM meta WHERE key LIKE 'from-%' ORDER BY key").pluck().all(),
        ["from-daemon-1", "from-daemon-2", "from-worker-1", "from-worker-2"],
      );
    } finally {
      census.close();
    }
    assert.equal(keys().length, 4, "nothing is lost once every connection is closed");
  });
});

test("rebuild removes orphaned WAL sidecars when the projection file is gone", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    await writeFile(`${dbPath}-wal`, "orphaned wal");
    await writeFile(`${dbPath}-shm`, "orphaned shm");
    await writeFact(memoryDir, "fact-new", "2026-01-02T00:00:00.000Z");

    await rebuildMemoryProjection({ memoryDir, dryRun: false });

    assert.ok(!existsSync(`${dbPath}-wal`));
    assert.ok(!existsSync(`${dbPath}-shm`));
    const reader = openProjectionReadonly(memoryDir);
    assert.ok(reader, "projection opens");
    try {
      assert.deepEqual(reader.prepare(MEMORY_IDS_SQL).pluck().all(), ["fact-new"]);
    } finally {
      reader.close();
    }
  });
});
