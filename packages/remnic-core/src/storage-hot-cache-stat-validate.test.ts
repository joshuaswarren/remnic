/**
 * COS-825 — the hot-memories cache survives version churn by stat validation.
 *
 * Every memory write bumps the corpus version sentinel, so on the old code a
 * version mismatch always meant a full corpus re-read (minutes on a large
 * store under observe traffic). The write path already patches the hot entry
 * in place (`updateCacheOnWrite`), so its contents are usually current; the
 * read path now validates the entry against a per-file stat snapshot
 * (mtime + size + path set) and promotes it instead of re-reading. Any real
 * disk change the patch could not have made (out-of-band edit, delete, add)
 * fails validation and falls back to the full scan.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { hotCacheReadStats } from "./memory-cache.js";
import { StorageManager } from "./storage.js";
import { bumpMemoryCorpusVersionForDir } from "./memory-corpus-version.js";

async function withDir(run: (memoryDir: string, storage: StorageManager) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-hot-stat-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(memoryDir, storage);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

test("a write-patched hot entry is promoted by stat validation, not re-read (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeMemory("fact", "alpha stat fact", { source: "test" });
    await storage.writeMemory("fact", "bravo stat fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;
    assert.equal(scansAfterFirst, 1, "first read is a full scan");

    // A storage-layer write patches the entry in place and bumps the corpus
    // version: validation (not a re-read) must serve the patched entry.
    await storage.writeMemory("fact", "charlie stat fact", { source: "test" });
    const memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst, "no full scan after a patched write");
    assert.equal(hotCacheReadStats.validatedHits, 1, "the entry was validated");
    assert.ok(memories.some((memory) => memory.content.includes("charlie stat fact")), "patched content is fresh");
    assert.equal(memories.length, 3);
  });
});

test("an out-of-band delete fails stat validation and forces a full scan (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    const a = await storage.writeMemory("fact", "alpha delete fact", { source: "test" });
    await storage.writeMemory("fact", "bravo delete fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;

    const memoryPath = (await storage.getMemoryById(a.id))!.path;
    await unlink(memoryPath);
    const memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst + 1, "a real disk change forces the scan");
    assert.equal(hotCacheReadStats.validatedHits, 0, "no validated hit when a file vanished");
    assert.ok(!memories.some((memory) => memory.content.includes("alpha delete fact")));
  });
});

test("an out-of-band edit fails stat validation and the new content is served (COS-825)", async () => {
  await withDir(async (memoryDir, storage) => {
    const a = await storage.writeMemory("fact", "alpha edit fact", { source: "test" });
    await storage.readAllMemories();
    const scansAfterFirst = hotCacheReadStats.fullScans;

    const memoryPath = (await storage.getMemoryById(a.id))!.path;
    await writeFile(memoryPath, (await storage.getMemoryById(a.id))!.content.replace("alpha", "OMEGA"));
    await utimes(memoryPath, new Date(), new Date(Date.now() + 5_000));
    bumpMemoryCorpusVersionForDir(memoryDir);
    const memories = await storage.readAllMemories();
    assert.equal(hotCacheReadStats.fullScans, scansAfterFirst + 1, "the edit forces the scan");
    assert.ok(memories.some((memory) => memory.content.includes("OMEGA")), "new content is visible");
  });
});
