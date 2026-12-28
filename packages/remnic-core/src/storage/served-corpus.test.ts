import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { StorageManager } from "../storage.js";
import { cleanupDir, mkTempMemoryDir } from "../testing/orchestrator-lite.js";
import type { MemoryFile } from "../types.js";
import { readIdentifiedCorpus, servedHotRead } from "./served-corpus.js";

/** A store with two memories, and a cold tier whose cache serves `cold`. */
async function makeStore(t: TestContext) {
  const memoryDir = await mkTempMemoryDir("served-corpus");
  t.after(() => cleanupDir(memoryDir));
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  await storage.writeMemory("fact", "The first one.", { source: "test" });
  await storage.writeMemory("fact", "The second one.", { source: "test" });
  const cold: MemoryFile[] = [];
  storage.readAllColdMemories = async () => cold;
  return { storage, cold };
}

test("a read that the caches serve again is identified by its records", async (t) => {
  const { storage, cold } = await makeStore(t);
  const { memories, identity } = await readIdentifiedCorpus(storage, () => cold);
  assert.equal(memories.length, 2);
  assert.ok(identity);
  assert.equal(identity.hot.deref(), servedHotRead(storage));
  assert.equal(identity.cold.deref(), cold);
});

test("a hot read that is not the one in the cache has no identity", async (t) => {
  const { storage, cold } = await makeStore(t);
  const readAll = storage.readAllMemories.bind(storage);
  for (const other of [
    (memories: MemoryFile[]) => memories.slice(1),
    (memories: MemoryFile[]) => memories.map((memory) => ({ ...memory })),
  ]) {
    storage.readAllMemories = async (options) => other(await readAll(options));
    const { memories, identity } = await readIdentifiedCorpus(storage, () => cold);
    assert.ok(servedHotRead(storage), "the cache does serve a read, only not this one");
    assert.ok(memories.length > 0);
    assert.equal(identity, null);
  }
});

test("a cold read that is not the one in the cache has no identity", async (t) => {
  const { storage } = await makeStore(t);
  for (const served of [null, []]) {
    assert.equal((await readIdentifiedCorpus(storage, () => served)).identity, null);
  }
});
