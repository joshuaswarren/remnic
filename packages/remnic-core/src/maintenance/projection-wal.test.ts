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
import { spawn } from "node:child_process";
import { once } from "node:events";
import fsSync, { existsSync, renameSync, type PathLike, type Stats, type StatSyncOptions, symlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  getMemoryProjectionPath,
  initializeMemoryProjectionDb,
  openProjectionReadonly,
} from "../memory-projection-store.js";
import { rewriteProjectedMemoryEntityReference } from "../memory-projection-mutations.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { publishPreparedProjection } from "./projection-journal.js";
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

/** Runs `code` in a second process. Resolves once it prints a line. */
async function spawnSqliteScript(code: string) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", `import Database from "better-sqlite3";\n${code}`],
    { cwd: PACKAGE_ROOT, stdio: ["pipe", "pipe", "inherit"], env: process.env },
  );
  await once(child.stdout, "data");
  return child;
}

async function createProjection(dbPath: string, source: string): Promise<void> {
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = openBetterSqlite3(dbPath);
  try {
    initializeMemoryProjectionDb(db);
    db.prepare("INSERT INTO meta(key, value) VALUES ('source', ?)").run(source);
  } finally {
    db.close();
  }
}

function readMeta(dbPath: string, key: string): string {
  const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    return String(db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key));
  } finally {
    db.close();
  }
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

test("rebuild over a WAL projection a crash left behind leaves a clean swapped file", async () => {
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

    // A writer that dies after its commit leaves the commit in the `-wal`.
    const writer = await spawnSqliteScript(`
      const db = new Database(${JSON.stringify(dbPath)});
      db.prepare("INSERT INTO meta(key, value) VALUES ('inplace', 'wal-only')").run();
      console.log("committed");
      setInterval(() => {}, 1000);
    `);
    writer.kill("SIGKILL");
    await once(writer, "exit");
    assert.ok(existsSync(`${dbPath}-wal`), "fixture leaves a -wal");

    await writeFact(memoryDir, "fact-new", "2026-01-03T00:00:00.000Z");
    const result = await rebuildMemoryProjection({ memoryDir, dryRun: false });

    assert.ok(!existsSync(`${dbPath}-wal`), "no stale -wal beside the swapped file");
    assert.ok(!existsSync(`${dbPath}-shm`), "no stale -shm beside the swapped file");
    const reader = openProjectionReadonly(memoryDir);
    assert.ok(reader, "swapped projection opens readonly");
    try {
      assert.deepEqual(reader.prepare(MEMORY_IDS_SQL).pluck().all(), ["fact-new", "fact-old"]);
    } finally {
      reader.close();
    }
    assert.ok(result.backupPath, "old projection is backed up");
    assert.equal(readMeta(result.backupPath, "inplace"), "wal-only");
  });
});

test("the swap waits for an open connection and keeps what that connection commits meanwhile", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    const backupPath = path.join(memoryDir, "backup", "memory-projection.sqlite");
    await createProjection(dbPath, "live");
    await createProjection(staged, "rebuilt");
    const writer = openBetterSqlite3(dbPath, { fileMustExist: true });
    writer.prepare("SELECT count(*) FROM meta").get();
    let attempts = 0;
    const kept = await publishPreparedProjection(staged, dbPath, backupPath, () => {
      attempts += 1;
      if (attempts < 3) return;
      assert.equal(writer.prepare("SELECT value FROM meta WHERE key = 'source'").pluck().get(), "live");
      writer.prepare("INSERT INTO meta(key, value) VALUES ('late', 'commit')").run();
      writer.close();
    });
    assert.equal(attempts, 3);
    assert.equal(kept, backupPath);
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
    assert.deepEqual([readMeta(backupPath, "source"), readMeta(backupPath, "late")], ["live", "commit"]);
  });
});

test("on Windows the swap closes its own connection first, and waits while the rename is refused", async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp-windows`;
    await createProjection(dbPath, "live");
    await createProjection(staged, "rebuilt");

    // Windows refuses to replace a file that is open. An open swap connection holds the exclusive lock,
    // so a write lock that cannot be taken shows it. The first two renames meet another program's handle.
    const rename: (from: PathLike, to: PathLike) => void = fsSync.renameSync;
    let otherHandles = 2;
    let refusedForOwnConnection = 0;
    t.mock.method(fsSync, "renameSync", (from: PathLike, to: PathLike) => {
      if (to !== dbPath) return rename(from, to);
      const probe = openBetterSqlite3(dbPath, { fileMustExist: true, timeout: 0 });
      try {
        probe.exec("BEGIN IMMEDIATE; ROLLBACK");
      } catch {
        refusedForOwnConnection += 1;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      } finally {
        probe.close();
      }
      if (otherHandles > 0) {
        otherHandles -= 1;
        throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    assert.ok(platform);
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await publishPreparedProjection(staged, dbPath, undefined);
    } finally {
      Object.defineProperty(process, "platform", platform);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    assert.equal(refusedForOwnConnection, 0, "the swap had closed its own connection");
    assert.equal(otherHandles, 0, "both refusals were waited out");
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
    assert.equal(existsSync(staged), false);
  });
});

/** File permissions stand in for an error that passes, such as too many open files. They do not stop root, nor Windows. */
const canLockOut = process.platform !== "win32" && process.getuid?.() !== 0;

test("a projection that cannot be opened for a moment is not taken from a connection that uses it", { skip: !canLockOut }, async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    const backupPath = path.join(memoryDir, "backup", "memory-projection.sqlite");
    await createProjection(dbPath, "live");
    await createProjection(staged, "rebuilt");
    const writer = openBetterSqlite3(dbPath, { fileMustExist: true });
    writer.prepare("SELECT count(*) FROM meta").get();
    await chmod(dbPath, 0o000);
    let attempts = 0;
    await publishPreparedProjection(staged, dbPath, backupPath, async () => {
      attempts += 1;
      if (attempts === 3) await chmod(dbPath, 0o644);
      if (attempts === 5) {
        writer.prepare("INSERT INTO meta(key, value) VALUES ('late', 'commit')").run();
        writer.close();
      }
    });
    assert.equal(attempts, 5, "it waited for the file and then for the connection");
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
    assert.equal(readMeta(backupPath, "late"), "commit", "the last commit reached the replaced file");
  });
});

test("a projection that nobody can open is replaced at the end of the wait", { skip: !canLockOut }, async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    await createProjection(dbPath, "live");
    await createProjection(staged, "rebuilt");
    await chmod(dbPath, 0o000);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let attempts = 0;
    await publishPreparedProjection(staged, dbPath, undefined, () => {
      attempts += 1;
      t.mock.timers.tick(20_000);
    });
    assert.equal(attempts, 2);
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
  });
});

test("a projection that stays in use is left as it is", async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    await createProjection(dbPath, "live");
    await createProjection(staged, "rebuilt");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const reader = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      reader.prepare("SELECT count(*) FROM meta").get();
      await assert.rejects(
        publishPreparedProjection(staged, dbPath, undefined, () => t.mock.timers.tick(20_000)),
        /stayed in use/,
      );
      assert.equal(reader.prepare("SELECT value FROM meta WHERE key = 'source'").pluck().get(), "live");
    } finally {
      reader.close();
    }
    assert.equal(readMeta(dbPath, "source"), "live");
    assert.equal(existsSync(staged), false, "the staged file is removed");
  });
});


test("a swap that fails leaves no second name of the live file as a backup", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const backupPath = path.join(memoryDir, "backup", "memory-projection.sqlite");
    await createProjection(dbPath, "live");
    await assert.rejects(publishPreparedProjection(`${dbPath}.missing`, dbPath, backupPath), /ENOENT/);
    assert.equal(existsSync(backupPath), false, "later writes to the live file would change this backup");
    assert.equal(readMeta(dbPath, "source"), "live");
  });
});

test("a first projection does not replace one that another process put there meanwhile", async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    const backupPath = path.join(memoryDir, "backup", "memory-projection.sqlite");
    await createProjection(staged, "rebuilt");
    await createProjection(`${dbPath}.other`, "other");

    // The other process wins right after this one has seen a free path, and keeps a commit in its -wal.
    const realStat = fsSync.lstatSync;
    const look = (file: PathLike, options?: StatSyncOptions): Stats | undefined => realStat(file, { ...options, bigint: false });
    let otherWriter: BetterSqlite3Database | undefined;
    t.mock.method(fsSync, "lstatSync", (file: PathLike, options?: StatSyncOptions) => {
      const found = look(file, options);
      if (file === dbPath && found === undefined) {
        fsSync.renameSync(`${dbPath}.other`, dbPath);
        otherWriter = openBetterSqlite3(dbPath, { fileMustExist: true });
        otherWriter.prepare("INSERT INTO meta(key, value) VALUES ('late', 'commit')").run();
      }
      return found;
    });
    syncBuiltinESMExports();
    let attempts = 0;
    try {
      await publishPreparedProjection(staged, dbPath, backupPath, () => {
        attempts += 1;
        if (attempts === 3) otherWriter?.close();
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      otherWriter?.close();
    }
    assert.equal(attempts, 3, "the swap waited for the other connection");
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
    assert.deepEqual([readMeta(backupPath, "source"), readMeta(backupPath, "late")], ["other", "commit"]);
    assert.equal(existsSync(staged), false, "the staged name is gone");
  });
});

test("the wait also ends when another process takes the free path again and again", async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    await createProjection(dbPath, "other");
    await createProjection(staged, "rebuilt");
    // The path looks free each time, and is taken by the time the file is to go there.
    const realStat = fsSync.lstatSync;
    t.mock.method(fsSync, "lstatSync", (file: PathLike, options?: StatSyncOptions) =>
      file === dbPath ? undefined : realStat(file, { ...options, bigint: false }));
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let attempts = 0;
    try {
      await assert.rejects(
        publishPreparedProjection(staged, dbPath, undefined, () => {
          attempts += 1;
          if (attempts > 5) throw new Error("the swap does not end");
          t.mock.timers.tick(20_000);
        }),
        /stayed in use/,
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(readMeta(dbPath, "source"), "other");
  });
});

test("a symlink that leads nowhere is replaced at the end of the wait", { skip: process.platform === "win32" }, async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    await createProjection(staged, "rebuilt");
    symlinkSync(path.join(memoryDir, "gone.sqlite"), dbPath);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let attempts = 0;
    await publishPreparedProjection(staged, dbPath, undefined, () => {
      attempts += 1;
      if (attempts > 5) throw new Error("the swap does not end");
      t.mock.timers.tick(20_000);
    });
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
  });
});

test("no event loop turn passes between the last cancellation check and the swap", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    await createProjection(dbPath, "live");
    await createProjection(staged, "rebuilt");
    const nextTurn = Promise.withResolvers<boolean>();
    await publishPreparedProjection(staged, dbPath, undefined, () => {
      setImmediate(() => nextTurn.resolve(existsSync(staged)));
    });
    assert.equal(await nextTurn.promise, false, "a cancellation in the next turn would come before the swap");
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
  });
});

// Windows does not replace an open file, so there a swap cannot hold its lock across the rename.
const lockCoversRename = { skip: process.platform === "win32" };

test("a write that waited out a swap goes to the rebuilt file", lockCoversRename, async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    for (const file of [dbPath, staged]) {
      await createProjection(file, file === staged ? "rebuilt" : "live");
      const db = openBetterSqlite3(file);
      try {
        db.prepare(`
          INSERT INTO memory_current
            (memory_id, category, status, path_rel, created_at, updated_at, source, confidence, confidence_tier, entity_ref)
          VALUES ('fact-a', 'fact', 'active', 'facts/fact-a.md', '2026-01-01', '2026-01-01', 'test', 0.8, 'implied', 'person-old')
        `).run();
      } finally {
        db.close();
      }
    }
    // The write below blocks this process while it waits for the lock, so another process swaps.
    // The pause lets it open the old file first. Without that overlap the test passes trivially.
    const swapper = await spawnSqliteScript(`
      import { renameSync } from "node:fs";
      const db = new Database(${JSON.stringify(dbPath)}, { timeout: 0 });
      db.pragma("locking_mode = EXCLUSIVE");
      db.pragma("journal_mode = DELETE");
      db.exec("BEGIN EXCLUSIVE");
      process.stdin.once("data", () => setTimeout(() => {
        renameSync(${JSON.stringify(staged)}, ${JSON.stringify(dbPath)});
        db.close();
        process.exit(0);
      }, 50));
      console.log("locked");
    `);
    try {
      const swapped = once(swapper, "exit");
      swapper.stdin.write("swap\n");
      await rewriteProjectedMemoryEntityReference(memoryDir, "fact-a", "person-old", "person-new");
      await swapped;
    } finally {
      swapper.kill();
    }
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
    const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(db.prepare("SELECT entity_ref FROM memory_current").pluck().get(), "person-new");
    } finally {
      db.close();
    }
  });
});

test("a write whose file is replaced right after it was opened goes to the rebuilt file", async (t) => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    const staged = `${dbPath}.tmp`;
    for (const file of [dbPath, staged]) {
      await createProjection(file, file === staged ? "rebuilt" : "live");
      const db = openBetterSqlite3(file);
      try {
        db.prepare(`
          INSERT INTO memory_current
            (memory_id, category, status, path_rel, created_at, updated_at, source, confidence, confidence_tier, entity_ref)
          VALUES ('fact-a', 'fact', 'active', 'facts/fact-a.md', '2026-01-01', '2026-01-01', 'test', 0.8, 'implied', 'person-old')
        `).run();
      } finally {
        db.close();
      }
    }
    // The write's first statement on the connection it opened: the same steps as a swap run just before it.
    const probe = openBetterSqlite3(dbPath);
    const proto: BetterSqlite3Database = Object.getPrototypeOf(probe);
    probe.close();
    const { pragma } = proto;
    t.mock.method(proto, "pragma", function (this: BetterSqlite3Database, ...args: Parameters<typeof pragma>) {
      if (existsSync(staged)) {
        const swapper = openBetterSqlite3(dbPath, { timeout: 0 });
        pragma.call(swapper, "locking_mode = EXCLUSIVE");
        assert.equal(pragma.call(swapper, "journal_mode = DELETE", { simple: true }), "delete");
        swapper.exec("BEGIN EXCLUSIVE");
        renameSync(staged, dbPath);
        swapper.close();
      }
      return pragma.apply(this, args);
    });
    await rewriteProjectedMemoryEntityReference(memoryDir, "fact-a", "person-old", "person-new");
    t.mock.restoreAll();
    assert.equal(existsSync(staged), false, "the swap ran inside the write");
    assert.equal(readMeta(dbPath, "source"), "rebuilt");
    const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(db.prepare("SELECT entity_ref FROM memory_current").pluck().get(), "person-new");
    } finally {
      db.close();
    }
  });
});

test("swaps stay whole while another process keeps opening the projection and writing to it", async () => {
  await withMemoryDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await createProjection(dbPath, "swap-0");
    // Two connections that overlap, so closing one does not always clear the -wal away.
    const writer = await spawnSqliteScript(`
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const writes = async (offset) => {
        await pause(offset);
        for (let i = 0; ; i++) {
          try {
            const db = new Database(${JSON.stringify(dbPath)}, { fileMustExist: true, timeout: 50 });
            try {
              db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('writer', ?)").run(String(i));
              await pause(3);
            } finally {
              db.close();
            }
          } catch (error) {
            if (!String(error.code).startsWith("SQLITE_BUSY") && error.code !== "SQLITE_READONLY_DBMOVED") throw error;
          }
          await pause(10 + (i % 7) * 5);
        }
      };
      console.log("writing");
      await Promise.all([writes(0), writes(2)]);
    `);
    try {
      for (let swap = 1; swap <= 6; swap += 1) {
        const staged = `${dbPath}.tmp-${swap}`;
        await createProjection(staged, `swap-${swap}`);
        await publishPreparedProjection(staged, dbPath, undefined);
        assert.equal(readMeta(dbPath, "source"), `swap-${swap}`, "old pages came back over the rebuilt file");
      }
      assert.equal(writer.exitCode, null, "the writer never failed");
    } finally {
      writer.kill();
    }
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
