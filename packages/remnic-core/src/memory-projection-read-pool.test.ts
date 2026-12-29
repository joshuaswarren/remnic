import assert from "node:assert/strict";
import fs from "node:fs";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { projectionPublishTiming, publishProjection } from "./maintenance/projection-publish.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { createProjectionReadPool } from "./memory-projection-read-pool.js";
import { stampProjectionBuild } from "./memory-projection-stamp.js";
import {
  __resetProjectionReadPoolForTest,
  __setProjectionReadonlyOpenerForTest,
  getMemoryProjectionPath,
  initializeMemoryProjectionDb,
  readProjectedMemoryBrowse,
  readProjectedMemoryState,
  readProjectedMemoryTimeline,
} from "./memory-projection-store.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "./runtime/better-sqlite.js";
import { StorageManager } from "./storage.js";

// Serialized: the opener seam and the read pool are process-global state.
const SERIAL = { concurrency: false } as const;

async function seededMemoryDir(): Promise<{
  memoryDir: string;
  storage: StorageManager;
  ids: string[];
}> {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-projection-pool-"));
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const written = await storage.writeMemory("fact", `pooled read payload ${i}`, {
      source: "test",
      tags: [`tag-${i}`],
      entityRef: "person:narwhal",
      confidence: 0.9,
    });
    ids.push(written.id);
  }
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  return { memoryDir, storage, ids };
}

test("repeated projection reads open the database once per file signature", SERIAL, async () => {
  const { memoryDir, storage, ids } = await seededMemoryDir();
  let opens = 0;
  const restore = __setProjectionReadonlyOpenerForTest((dbPath, options) => {
    opens += 1;
    return openBetterSqlite3(dbPath, options);
  });
  try {
    for (const id of ids) {
      assert.ok(readProjectedMemoryState(memoryDir, id));
      assert.ok(readProjectedMemoryTimeline(memoryDir, id, 50));
    }
    assert.ok(readProjectedMemoryBrowse(memoryDir, { limit: 10, offset: 0 }));
    // Nine reads, one native open: the pooled handle is re-leased.
    assert.equal(opens, 1);

    await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    // A rebuild publishes a new file: the pooled handle is dropped and reopened.
    assert.equal(opens, 2);
  } finally {
    restore();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("pooled reads match a cold read and never serve a stale snapshot", SERIAL, async () => {
  const { memoryDir, ids } = await seededMemoryDir();
  try {
    const cold = readProjectedMemoryState(memoryDir, ids[0]);
    assert.ok(cold);
    // The next lease reuses the pooled handle: identical row content.
    assert.deepEqual(readProjectedMemoryState(memoryDir, ids[0]), cold);
    assert.deepEqual(
      readProjectedMemoryTimeline(memoryDir, ids[0], 50),
      readProjectedMemoryTimeline(memoryDir, ids[0], 50)
    );
    const browseA = readProjectedMemoryBrowse(memoryDir, { limit: 10, offset: 0 });
    const browseB = readProjectedMemoryBrowse(memoryDir, { limit: 10, offset: 0 });
    assert.deepEqual(browseB, browseA);

    // An in-place write on the same file (no rebuild, same inode): the fresh
    // BEGIN on the next lease must see it — the pool may not serve the old tx.
    const writer = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
    try {
      writer
        .prepare("UPDATE memory_current SET preview_text = ? WHERE memory_id = ?")
        .run("preview written post-pool", ids[0]);
      const seen = readProjectedMemoryState(memoryDir, ids[0]);
      assert.equal(seen?.preview, "preview written post-pool");

      // An in-place schema change bumps PRAGMA schema_version: the memoized
      // column set is discarded and the read still answers, not null.
      writer.exec("ALTER TABLE memory_current ADD COLUMN pool_probe TEXT");
      const afterAlter = readProjectedMemoryState(memoryDir, ids[0]);
      assert.equal(afterAlter?.preview, "preview written post-pool");
      assert.equal(afterAlter?.memoryId, ids[0]);
    } finally {
      writer.close();
    }
  } finally {
    __resetProjectionReadPoolForTest();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a missing projection signature closes the idle pooled handle", SERIAL, async (t) => {
  const { memoryDir, ids } = await seededMemoryDir();
  const dbs: BetterSqlite3Database[] = [];
  const restore = __setProjectionReadonlyOpenerForTest((dbPath, options) => {
    const db = openBetterSqlite3(dbPath, options);
    dbs.push(db);
    return db;
  });
  try {
    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    assert.equal(dbs[0]?.open, true);

    const dbPath = getMemoryProjectionPath(memoryDir);
    const statSync = fs.statSync;
    // Simulate unlink during lookup without requiring unlink of an open file on Windows.
    const missing = t.mock.method(fs, "statSync", (...args: Parameters<typeof statSync>) => {
      if (args[0] === dbPath) throw Object.assign(new Error("removed projection"), { code: "ENOENT" });
      return statSync(...args);
    });
    try {
      assert.equal(readProjectedMemoryState(memoryDir, ids[0]), null);
      assert.equal(readProjectedMemoryBrowse(memoryDir, { limit: 5, offset: 0 }), null);
      assert.equal(dbs[0]?.open, false, "the idle handle must not pin the missing file");
      assert.equal(dbs.length, 1, "absence must not try to open the file");
    } finally {
      missing.mock.restore();
    }

    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    assert.equal(dbs.length, 2, "a projection at the same path gets a fresh handle");
  } finally {
    restore();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a failed BEGIN closes the fresh handle and the next read can retry", SERIAL, async () => {
  const { memoryDir, ids } = await seededMemoryDir();
  const dbs: BetterSqlite3Database[] = [];
  const restore = __setProjectionReadonlyOpenerForTest((dbPath, options) => {
    const db = openBetterSqlite3(dbPath, options);
    dbs.push(db);
    if (dbs.length === 1) {
      const exec = db.exec.bind(db);
      db.exec = (sql) => {
        if (sql === "BEGIN") throw new Error("injected BEGIN failure");
        return exec(sql);
      };
    }
    return db;
  });
  try {
    assert.equal(readProjectedMemoryState(memoryDir, ids[0]), null);
    assert.equal(dbs.length, 1);
    assert.equal(dbs[0]?.open, false);

    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    assert.equal(dbs.length, 2, "a successful retry is pooled");
    assert.equal(dbs[1]?.inTransaction, false);
  } finally {
    restore();
    for (const db of dbs) if (db.open) db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a failed schema-version probe cannot publish a permanently checked-out lease", SERIAL, async () => {
  const { memoryDir, ids } = await seededMemoryDir();
  const dbs: BetterSqlite3Database[] = [];
  const restore = __setProjectionReadonlyOpenerForTest((dbPath, options) => {
    const db = openBetterSqlite3(dbPath, options);
    dbs.push(db);
    if (dbs.length === 1) {
      const pragma = db.pragma.bind(db);
      db.pragma = (source, settings) => {
        if (source === "schema_version") throw new Error("injected schema-version failure");
        return pragma(source, settings);
      };
    }
    return db;
  });
  try {
    assert.equal(readProjectedMemoryState(memoryDir, ids[0]), null);
    assert.equal(dbs.length, 1);
    assert.equal(dbs[0]?.open, false);

    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    assert.ok(readProjectedMemoryBrowse(memoryDir, { limit: 5, offset: 0 }));
    assert.equal(dbs.length, 2, "subsequent reads share one healthy lease");
    assert.equal(dbs[1]?.inTransaction, false);
  } finally {
    restore();
    for (const db of dbs) if (db.open) db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
test("an idle handle closes once its idle lifetime runs out, without a read coming in", SERIAL, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-projection-pool-idle-"));
  try {
    const dbPath = path.join(dir, "projection.sqlite");
    const seed = openBetterSqlite3(dbPath);
    seed.exec("CREATE TABLE t(x)");
    seed.close();

    let opens = 0;
    const pool = createProjectionReadPool<string>({
      open: (openPath) => {
        opens += 1;
        const db = openBetterSqlite3(openPath, { readonly: true, fileMustExist: true });
        // The pool's opener contract: the connection starts inside its read transaction.
        db.exec("BEGIN");
        return db;
      },
      readSchema: () => "schema",
      onSetupFailure: () => {},
      maxIdleMs: 50,
    });
    const lease = pool.acquire(dbPath, dir);
    assert.ok(lease);
    assert.equal(opens, 1);
    pool.release(lease);
    assert.equal(lease.db.open, true, "the handle stays open while it is only idle");

    // No read comes in, so the lazy check on acquire cannot do this: the sweeper must.
    t.mock.timers.tick(49);
    assert.equal(lease.db.open, true, "the handle stays open before its idle lifetime runs out");
    t.mock.timers.tick(1);
    assert.equal(lease.db.open, false, "the sweeper closed the idle handle");

    const next = pool.acquire(dbPath, dir);
    assert.ok(next);
    assert.equal(opens, 2, "the closed handle is not leased again");
    pool.release(next);
    pool.clear();
    assert.equal(next.db.open, false, "a drain closes the idle handle at once");
  } finally {
    __resetProjectionReadPoolForTest();
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * A publish that must leave WAL mode to change the page size loses every try
 * while an idle pooled handle has the file open (#4197). The drain registered
 * on the publish path has to close it first, in the same event-loop turn as
 * the journal switch.
 */
test("a publish that changes the page size lands while a pooled reader sits idle", SERIAL, async (t) => {
  const { memoryDir, storage, ids } = await seededMemoryDir();
  let opens = 0;
  const restore = __setProjectionReadonlyOpenerForTest((dbPath, options) => {
    opens += 1;
    return openBetterSqlite3(dbPath, options);
  });
  // A broken fix must fail fast, not burn the default 30 s wait per publish.
  const beforeWaitMs = projectionPublishTiming.waitMs;
  t.after(() => {
    projectionPublishTiming.waitMs = beforeWaitMs;
  });
  projectionPublishTiming.waitMs = 2_000;
  try {
    // Warm the pool: one open serves every read, and the handle stays idle open.
    for (const id of ids) assert.ok(readProjectedMemoryState(memoryDir, id));
    assert.ok(readProjectedMemoryTimeline(memoryDir, ids[0], 50));
    assert.equal(opens, 1);

    const livePath = getMemoryProjectionPath(memoryDir);
    const liveBefore = openBetterSqlite3(livePath, { readonly: true, fileMustExist: true });
    assert.equal(liveBefore.pragma("journal_mode", { simple: true }), "wal");
    assert.equal(liveBefore.pragma("page_size", { simple: true }), 4096);
    liveBefore.close();

    // A staged build of another page size: the publish has to leave WAL mode.
    const stagedPath = path.join(memoryDir, "manual-staged-8192.sqlite");
    const staged = openBetterSqlite3(stagedPath);
    try {
      staged.pragma("page_size = 8192");
      initializeMemoryProjectionDb(staged);
      staged
        .prepare(
          `INSERT INTO memory_current (
             memory_id, category, status, lifecycle_state, path_rel, created_at, updated_at,
             entity_ref, source, confidence, confidence_tier, memory_kind,
             access_count, last_accessed, tags_json, preview_text, private_record
           ) VALUES (?, 'fact', 'active', 'current', ?, '2026-12-01T00:00:00Z', '2026-12-26T00:00:00Z',
             'person:narwhal', 'test', 0.9, 'high', 'fact', 0, '2026-12-26T00:00:00Z', '[]', 'staged preview', 0)`
        )
        .run(ids[0], `facts/${ids[0]}.md`);
      stampProjectionBuild(staged);
    } finally {
      staged.close();
    }

    const { ino } = statSync(livePath);
    await publishProjection(stagedPath, livePath);
    assert.equal(statSync(livePath).ino, ino, "the file was not replaced");

    const live = openBetterSqlite3(livePath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(live.pragma("page_size", { simple: true }), 8192, "the staged page size landed");
    } finally {
      live.close();
    }

    // The drained handle is gone; the next read opens the published file fresh.
    assert.ok(readProjectedMemoryState(memoryDir, ids[0]));
    assert.equal(opens, 2);
  } finally {
    restore();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
