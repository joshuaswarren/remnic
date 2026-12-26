import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import {
  __resetProjectionReadPoolForTest,
  __setProjectionReadonlyOpenerForTest,
  getMemoryProjectionPath,
  readProjectedMemoryBrowse,
  readProjectedMemoryState,
  readProjectedMemoryTimeline,
} from "./memory-projection-store.js";
import { openBetterSqlite3, type BetterSqlite3Database } from "./runtime/better-sqlite.js";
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
    assert.deepEqual(readProjectedMemoryTimeline(memoryDir, ids[0], 50),
      readProjectedMemoryTimeline(memoryDir, ids[0], 50));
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
