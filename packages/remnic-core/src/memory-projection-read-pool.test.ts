import assert from "node:assert/strict";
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
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";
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

test("a deleted projection file drops the pooled handle instead of pinning it", SERIAL, async () => {
  const { memoryDir, ids } = await seededMemoryDir();
  try {
    assert.ok(readProjectedMemoryState(memoryDir, ids[0])); // pools the handle
    await rm(getMemoryProjectionPath(memoryDir), { force: true });
    // Same pooled handle would keep reading the deleted inode forever; the
    // signature check must close it and report the file absent.
    assert.equal(readProjectedMemoryState(memoryDir, ids[0]), null);
    assert.equal(readProjectedMemoryBrowse(memoryDir, { limit: 5, offset: 0 }), null);
  } finally {
    __resetProjectionReadPoolForTest();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
