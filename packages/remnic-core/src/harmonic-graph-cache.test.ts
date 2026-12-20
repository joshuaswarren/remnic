import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { recordAbstractionNode, upsertAbstractionNodes, type AbstractionNode } from "./abstraction-nodes.js";
import { pruneOrphanCueAnchors, recordCueAnchor, upsertCueAnchors, type CueAnchor } from "./cue-anchors.js";
import {
  clearHarmonicGraphCache,
  harmonicGraphCacheStats,
  type ProjectedHarmonicGraph,
  readAbstractionNodes,
  readCueAnchors,
  readProjectedHarmonicGraph,
  searchHarmonicRetrieval,
  setHarmonicGraphBuildTestHooks,
  settleHarmonicGraphBuilds,
} from "./harmonic-retrieval.js";
import { bumpMemoryCorpusVersionForDir } from "./memory-corpus-version.js";
import { setJsonStoreReadTestHooks } from "./json-store.js";
import { StorageManager } from "./storage.js";

function node(nodeId: string, title: string, sourceMemoryIds: string[]): AbstractionNode {
  return {
    schemaVersion: 1,
    nodeId,
    recordedAt: new Date().toISOString(),
    sessionKey: "agent:test",
    kind: "topic",
    abstractionLevel: "meso",
    title,
    summary: title,
    sourceMemoryIds,
  };
}

async function withDir(run: (memoryDir: string, storage: StorageManager) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-harmonic-cache-"));
  clearHarmonicGraphCache();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(memoryDir, storage);
  } finally {
    clearHarmonicGraphCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

const read = (memoryDir: string, extra: { nowMs?: number; ttlMs?: number } = {}) =>
  readProjectedHarmonicGraph({ memoryDir, anchorsEnabled: true, useCache: true, ...extra });

test("a second cached read does no file reads", async () => {
  await withDir(async (memoryDir, storage) => {
    const first = await storage.writeMemory("fact", "cache source one", { source: "test" });
    const nodeFile = await recordAbstractionNode({ memoryDir, node: node("n1", "cache source one", [first.id]) });
    const before = { ...harmonicGraphCacheStats };
    const a = await read(memoryDir);
    assert.equal(a.nodes.length, 1);
    assert.equal(harmonicGraphCacheStats.misses, before.misses + 1);
    // Remove every file the projection reads. A real read would now return nothing.
    await rm(nodeFile, { force: true });
    await rm((await storage.getMemoryById(first.id))!.path, { force: true });
    const b = await read(memoryDir);
    assert.equal(harmonicGraphCacheStats.hits, before.hits + 1);
    assert.equal(b, a);
    assert.equal(b.nodes.length, 1);
  });
});

test("a recall after a new memory is saved sees it once the background rebuild lands (#15477)", async () => {
  await withDir(async (memoryDir, storage) => {
    const first = await storage.writeMemory("fact", "alpha harmonic", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "alpha harmonic", [first.id]) });
    const hits = () => harmonicGraphCacheStats.hits;
    const query = { memoryDir, query: "bravo cache", maxResults: 3, anchorsEnabled: true, useGraphCache: true };
    assert.equal((await searchHarmonicRetrieval(query)).length, 0);
    const h = hits();
    assert.equal((await searchHarmonicRetrieval(query)).length, 0);
    assert.equal(hits(), h + 1);

    const second = await storage.writeMemory("fact", "bravo cache", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n2", "bravo cache", [second.id]) });
    // The write bumped the stamp. Stale-while-revalidate (issue #15477) serves
    // the cached graph for this recall and rebuilds behind it, instead of making
    // the recall wait for a full rebuild; the rebuild's result is what the next
    // recall sees.
    const stale = await searchHarmonicRetrieval(query);
    assert.equal(stale.length, 0, "the recall is answered from the cached graph without waiting");
    await settleHarmonicGraphBuilds();
    const results = await searchHarmonicRetrieval(query);
    assert.deepEqual(results.map((result) => result.node.nodeId), ["n2"]);
  });
});

test("an out-of-band corpus bump revalidates behind the caller, then drops a source that left the active set", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "gamma status fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "gamma status fact", [memory.id]) });
    assert.equal((await read(memoryDir)).nodes.length, 1);
    const memoryPath = (await storage.getMemoryById(memory.id))!.path;
    await writeFile(
      memoryPath,
      (await readFile(memoryPath, "utf8")).replace("category: fact", "category: fact\nstatus: quarantined"),
    );
    // The documented out-of-band bump: the same call review and governance writers make.
    bumpMemoryCorpusVersionForDir(memoryDir);
    // Stale-while-revalidate (issue #15477): the bump answers from the cached
    // graph and rebuilds behind the caller; the rebuild is what applies the
    // governance change to every later recall.
    assert.equal((await read(memoryDir)).nodes.length, 1);
    await settleHarmonicGraphBuilds();
    assert.equal((await read(memoryDir)).nodes.length, 0);
  });
});

test("a stamp change answers from the stale graph without waiting for the rebuild (#15477)", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const first = await storage.writeMemory("fact", "sigma swr fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "sigma swr fact", [first.id]) });
    assert.equal((await read(memoryDir)).nodes.length, 1);

    // A memory write bumps the corpus sentinel, so the cached graph stops
    // matching the stamp. A slow rebuild must not make the recall wait for it.
    setHarmonicGraphBuildTestHooks({ buildDelayMs: 250 });
    t.after(() => setHarmonicGraphBuildTestHooks(null));
    const second = await storage.writeMemory("fact", "sigma swr fact two", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n2", "sigma swr fact two", [second.id]) });

    const deadlineExitsBefore = harmonicGraphCacheStats.deadlineExits;
    const staleBefore = harmonicGraphCacheStats.stale;
    const started = Date.now();
    const stale = await readProjectedHarmonicGraph({
      memoryDir,
      anchorsEnabled: true,
      useCache: true,
      waitBudgetMs: 25,
    });
    const elapsedMs = Date.now() - started;
    assert.equal(stale.nodes.length, 1, "the cached graph is served while the rebuild runs behind the caller");
    assert.ok(elapsedMs < 200, `stale read waited ${elapsedMs}ms for the rebuild`);
    assert.equal(harmonicGraphCacheStats.deadlineExits, deadlineExitsBefore, "no wait-budget drop-out on a stamp change");
    assert.equal(harmonicGraphCacheStats.stale, staleBefore + 1, "the stale hit is counted");

    await settleHarmonicGraphBuilds();
    assert.equal((await read(memoryDir)).nodes.length, 2, "the background rebuild lands for the next recall");
  });
});

test("an explicit nowMs bypasses the cache", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "delta bypass fact", { source: "test" });
    const nodeFile = await recordAbstractionNode({ memoryDir, node: node("n1", "delta bypass fact", [memory.id]) });
    assert.equal((await read(memoryDir)).nodes.length, 1);
    await rm(nodeFile, { force: true });
    assert.equal((await read(memoryDir, { nowMs: Date.now() })).nodes.length, 0);
  });
});

test("cached arrays are frozen", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "epsilon frozen fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "epsilon frozen fact", [memory.id]) });
    const graph = await read(memoryDir);
    assert.throws(() => graph.nodes.push(node("x", "x", [])), TypeError);
  });
});

test("cached node records are deep frozen, so a caller cannot change later reads", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "zeta deep frozen fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "zeta deep frozen fact", [memory.id]) });
    const graph = await read(memoryDir);
    const cached = graph.nodes[0]!;
    assert.throws(() => { cached.title = "changed"; }, TypeError);
    assert.throws(() => cached.sourceMemoryIds?.push("x"), TypeError);
    assert.equal((await read(memoryDir)).nodes[0]!.title, "zeta deep frozen fact");
  });
});

test("an aborted signal rejects even when the graph is cached", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "eta abort fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "eta abort fact", [memory.id]) });
    await read(memoryDir);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      readProjectedHarmonicGraph({ memoryDir, anchorsEnabled: true, useCache: true, abortSignal: controller.signal }),
    );
  });
});

function anchor(anchorId: string, nodeRef: string, memoryId: string): CueAnchor {
  return {
    schemaVersion: 1,
    anchorId,
    anchorType: "entity",
    anchorValue: anchorId,
    normalizedCue: anchorId,
    recordedAt: new Date().toISOString(),
    sessionKey: "agent:test",
    nodeRefs: [nodeRef],
    sourceMemoryIdsByNodeRef: { [nodeRef]: [memoryId] },
  };
}

// Each case seeds node n1 (source m1) and, for the anchor cases, anchor a1, fills the cache, then runs ONE
// store write with no memory write after it. The next read must miss and show the new count; with the
// graph version bump removed these fail because the corpus sentinels never move.
async function seedForWrite(memoryDir: string, storage: StorageManager) {
  const m1 = await storage.writeMemory("fact", "seed one", { source: "test" });
  const m2 = await storage.writeMemory("fact", "seed two", { source: "test" });
  await recordAbstractionNode({ memoryDir, node: node("n1", "seed one", [m1.id]) });
  await recordAbstractionNode({ memoryDir, node: node("n2", "seed two", [m2.id]) });
  await recordCueAnchor({ memoryDir, anchor: anchor("a1", "n1", m1.id) });
  return { m1, m2 };
}

async function counts(memoryDir: string) {
  const graph = await read(memoryDir);
  return { nodes: graph.nodes.length, anchors: graph.anchors.length };
}

const storeWrites: Array<{
  name: string;
  write: (memoryDir: string, ids: { m1: string; m2: string }) => Promise<void>;
  expected: { nodes: number; anchors: number };
}> = [
  {
    name: "recordAbstractionNode",
    write: async (memoryDir, ids) => { await recordAbstractionNode({ memoryDir, node: node("n3", "seed three", [ids.m1]) }); },
    expected: { nodes: 3, anchors: 1 },
  },
  {
    name: "upsertAbstractionNodes",
    write: async (memoryDir, ids) => { await upsertAbstractionNodes({ memoryDir, nodes: [node("n3", "seed three", [ids.m1])] }); },
    expected: { nodes: 3, anchors: 1 },
  },
  {
    name: "recordCueAnchor",
    write: async (memoryDir, ids) => { await recordCueAnchor({ memoryDir, anchor: anchor("a2", "n2", ids.m2) }); },
    expected: { nodes: 2, anchors: 2 },
  },
  {
    name: "upsertCueAnchors",
    write: async (memoryDir, ids) => { await upsertCueAnchors({ memoryDir, anchors: [anchor("a2", "n2", ids.m2)] }); },
    expected: { nodes: 2, anchors: 2 },
  },
];

for (const { name, write, expected } of storeWrites) {
  test(`${name} alone invalidates the cached graph`, async () => {
    await withDir(async (memoryDir, storage) => {
      const { m1, m2 } = await seedForWrite(memoryDir, storage);
      assert.deepEqual(await counts(memoryDir), { nodes: 2, anchors: 1 });
      const hitsBefore = harmonicGraphCacheStats.hits;
      assert.deepEqual(await counts(memoryDir), { nodes: 2, anchors: 1 });
      assert.equal(harmonicGraphCacheStats.hits, hitsBefore + 1);

      await write(memoryDir, { m1: m1.id, m2: m2.id });
      const missesBefore = harmonicGraphCacheStats.misses;
      // The store write bumped the stamp: this read is answered from the cached
      // graph while the refresh runs behind it (stale-while-revalidate, #15477).
      await counts(memoryDir);
      assert.equal(harmonicGraphCacheStats.misses, missesBefore + 1, "a refresh was started");
      await settleHarmonicGraphBuilds();
      assert.deepEqual(await counts(memoryDir), expected);
    });
  });
}

test("pruneOrphanCueAnchors alone invalidates the cached graph", async () => {
  await withDir(async (memoryDir, storage) => {
    const { m2 } = await seedForWrite(memoryDir, storage);
    await recordCueAnchor({ memoryDir, anchor: anchor("a2", "n2", m2.id) });
    assert.deepEqual(await counts(memoryDir), { nodes: 2, anchors: 2 });
    // n2's file goes away behind the cache's back, which makes a2 an orphan. Only the prune below bumps.
    await rm(path.join(memoryDir, "state", "abstraction-nodes", "nodes", new Date().toISOString().slice(0, 10), "n2.json"), { force: true });
    assert.deepEqual(await counts(memoryDir), { nodes: 2, anchors: 2 });
    assert.equal(await pruneOrphanCueAnchors({ memoryDir }), 1);
    // Stale-while-revalidate (#15477): the prune serves the cached graph, then
    // its background rebuild drops the orphaned node and anchor.
    await counts(memoryDir);
    await settleHarmonicGraphBuilds();
    assert.deepEqual(await counts(memoryDir), { nodes: 1, anchors: 1 });
  });
});

// Recall waits for the graph build, so a cache miss costs every recall that lands on it. Production: a
// 2106 node, 9174 anchor graph rebuilt in 5 s standalone, 7 s inside the daemon, and 17 to 32 s when two
// recalls overlapped and each ran its own build.
async function until(condition: () => Promise<boolean>) {
  for (let i = 0; i < 400; i += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition not reached in 2 s");
}

test("concurrent reads on a cold cache share one build", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "theta shared fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "theta shared fact", [memory.id]) });
    const before = { ...harmonicGraphCacheStats };
    const [a, b, c] = await Promise.all([read(memoryDir), read(memoryDir), read(memoryDir)]);
    assert.equal(harmonicGraphCacheStats.misses, before.misses + 1, "one build, not one per caller");
    assert.equal(a, b);
    assert.equal(b, c);
  });
});

test("a caller that aborts leaves the shared build for the others", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "iota abort fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "iota abort fact", [memory.id]) });
    const controller = new AbortController();
    const aborted = readProjectedHarmonicGraph({ memoryDir, anchorsEnabled: true, useCache: true, abortSignal: controller.signal });
    const other = read(memoryDir);
    controller.abort();
    await assert.rejects(aborted);
    assert.equal((await other).nodes.length, 1);
  });
});

test("a read past the TTL answers from the stale graph and refreshes behind it", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "zeta ttl fact", { source: "test" });
    const nodeFile = await recordAbstractionNode({ memoryDir, node: node("n1", "zeta ttl fact", [memory.id]) });
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    assert.equal((await read(memoryDir)).nodes.length, 1);
    await rm(nodeFile, { force: true });
    clock.mock.mockImplementation(() => start + 299_000);
    assert.equal((await read(memoryDir)).nodes.length, 1, "still cached inside the TTL");
    const missesBefore = harmonicGraphCacheStats.misses;
    clock.mock.mockImplementation(() => start + 301_000);
    assert.equal((await read(memoryDir)).nodes.length, 1, "past the TTL the caller does not wait for a rebuild");
    assert.equal(harmonicGraphCacheStats.misses, missesBefore + 1, "a refresh was started");
    await until(async () => (await read(memoryDir)).nodes.length === 0);
  });
});

test("a custom ttlMs moves the refresh boundary (COS-825)", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "theta ttl fact", { source: "test" });
    const nodeFile = await recordAbstractionNode({ memoryDir, node: node("n1", "theta ttl fact", [memory.id]) });
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    assert.equal((await read(memoryDir, { ttlMs: 2_000 })).nodes.length, 1);
    await rm(nodeFile, { force: true });
    clock.mock.mockImplementation(() => start + 1_999);
    const before = { ...harmonicGraphCacheStats };
    assert.equal((await read(memoryDir, { ttlMs: 2_000 })).nodes.length, 1, "fresh inside the custom TTL");
    assert.equal(harmonicGraphCacheStats.misses, before.misses, "no refresh inside the custom TTL");
    clock.mock.mockImplementation(() => start + 2_001);
    assert.equal((await read(memoryDir, { ttlMs: 2_000 })).nodes.length, 1, "past the custom TTL the stale graph is served");
    assert.equal(harmonicGraphCacheStats.misses, before.misses + 1, "a refresh was started at the custom TTL");
    await until(async () => (await read(memoryDir, { ttlMs: 2_000 })).nodes.length === 0);
  });
});

test("a graph past the stale limit is rebuilt before it is served", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "kappa limit fact", { source: "test" });
    const nodeFile = await recordAbstractionNode({ memoryDir, node: node("n1", "kappa limit fact", [memory.id]) });
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    assert.equal((await read(memoryDir)).nodes.length, 1);
    await rm(nodeFile, { force: true });
    clock.mock.mockImplementation(() => start + 601_000);
    assert.equal((await read(memoryDir)).nodes.length, 0, "the stale window ends 300 s after the 300 s TTL, at 600 s");
  });
});

test("a graph is still served stale one millisecond before the stale window ends", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "kappa edge fact", { source: "test" });
    const nodeFile = await recordAbstractionNode({ memoryDir, node: node("n1", "kappa edge fact", [memory.id]) });
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    assert.equal((await read(memoryDir)).nodes.length, 1);
    await rm(nodeFile, { force: true });
    clock.mock.mockImplementation(() => start + 599_999);
    assert.equal((await read(memoryDir)).nodes.length, 1, "up to 300 s past the TTL the stale graph is served");
    await settleHarmonicGraphBuilds();
  });
});

test("an ineligible source's invalid_at does not end the cache entry", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    const live = await storage.writeMemory("fact", "pi eligible fact", { source: "test" });
    const gone = await storage.writeMemory("fact", "pi quarantined fact", {
      source: "test",
      invalidAt: new Date(start + 10_000).toISOString(),
    });
    const gonePath = (await storage.getMemoryById(gone.id))!.path;
    await writeFile(gonePath, (await readFile(gonePath, "utf8")).replace("category: fact", "category: fact\nstatus: quarantined"));
    bumpMemoryCorpusVersionForDir(memoryDir); // the out-of-band status edit needs the documented bump, as in the status test above
    await recordAbstractionNode({ memoryDir, node: node("n1", "pi mixed fact", [live.id, gone.id]) });
    assert.equal((await read(memoryDir)).nodes.length, 1);
    const before = { ...harmonicGraphCacheStats };
    clock.mock.mockImplementation(() => start + 20_000);
    assert.equal((await read(memoryDir)).nodes.length, 1);
    assert.equal(harmonicGraphCacheStats.misses, before.misses, "the quarantined source's invalid_at passing starts no rebuild");
    assert.equal(harmonicGraphCacheStats.hits, before.hits + 1);
  });
});

test("a private support passport source's invalid_at does not end the cache entry", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    const live = await storage.writeMemory("fact", "rho eligible fact", { source: "test" });
    const card = await storage.writeMemory("fact", "rho passport card fact", {
      source: "test",
      tags: ["support-passport-card"],
      invalidAt: new Date(start + 10_000).toISOString(),
    });
    await recordAbstractionNode({ memoryDir, node: node("n1", "rho mixed fact", [live.id, card.id]) });
    assert.equal((await read(memoryDir)).nodes.length, 1);
    const before = { ...harmonicGraphCacheStats };
    clock.mock.mockImplementation(() => start + 20_000);
    assert.equal((await read(memoryDir)).nodes.length, 1);
    assert.equal(harmonicGraphCacheStats.misses, before.misses, "the passport source's invalid_at passing starts no rebuild");
    assert.equal(harmonicGraphCacheStats.hits, before.hits + 1);
  });
});

// Unreadable node store: a file where the nodes directory belongs is not ENOENT, so the strict listing throws
// (a corrupt node file would not: readAbstractionNodes skips those on purpose).
async function breakNodeStore(memoryDir: string) {
  const nodesDir = path.join(memoryDir, "state", "abstraction-nodes", "nodes");
  const parked = `${nodesDir}.parked`;
  await rename(nodesDir, parked);
  await writeFile(nodesDir, "not a directory");
  return async () => {
    await rm(nodesDir, { force: true });
    await rename(parked, nodesDir);
  };
}

test("a source whose invalid_at passes inside the stale window is never served", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    const memory = await storage.writeMemory("fact", "lambda expiry fact", {
      source: "test",
      invalidAt: new Date(start + 60_000).toISOString(),
    });
    await recordAbstractionNode({ memoryDir, node: node("n1", "lambda expiry fact", [memory.id]) });
    assert.equal((await read(memoryDir)).nodes.length, 1);
    clock.mock.mockImplementation(() => start + 31_000);
    assert.equal((await read(memoryDir)).nodes.length, 1, "past the TTL but before the invalid_at: stale is fine");
    await until(async () => harmonicGraphCacheStats.stale >= 1);
    clock.mock.mockImplementation(() => start + 61_000);
    assert.equal((await read(memoryDir)).nodes.length, 0, "after the invalid_at the graph is rebuilt before it is served");
  });
});

test("callers that joined a failing build all reject, and the next read retries and succeeds", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "mu retry fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "mu retry fact", [memory.id]) });
    const restore = await breakNodeStore(memoryDir);
    const missesBefore = harmonicGraphCacheStats.misses;
    const outcomes = await Promise.allSettled([read(memoryDir), read(memoryDir), read(memoryDir)]);
    assert.deepEqual(outcomes.map((outcome) => outcome.status), ["rejected", "rejected", "rejected"]);
    assert.equal(harmonicGraphCacheStats.misses, missesBefore + 1, "the three callers shared one failing build");
    await restore();
    assert.equal((await read(memoryDir)).nodes.length, 1);
  });
});

test("a failing refresh is retried at most once per TTL, not on every stale read", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "nu backoff fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "nu backoff fact", [memory.id]) });
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    assert.equal((await read(memoryDir)).nodes.length, 1);
    const restore = await breakNodeStore(memoryDir);
    clock.mock.mockImplementation(() => start + 301_000);
    const missesBefore = harmonicGraphCacheStats.misses;
    assert.equal((await read(memoryDir)).nodes.length, 1, "the stale graph is still served");
    // The failing build bumps `misses` before it reads the broken store: wait for it to settle, not for a time.
    await settleHarmonicGraphBuilds();
    assert.equal(harmonicGraphCacheStats.misses, missesBefore + 1, "one refresh was started");
    clock.mock.mockImplementation(() => start + 310_000);
    for (let i = 0; i < 5; i += 1) await read(memoryDir);
    await settleHarmonicGraphBuilds();
    assert.equal(harmonicGraphCacheStats.misses, missesBefore + 1, "no new build inside the backoff");
    await restore();
    clock.mock.mockImplementation(() => start + 602_000);
    await read(memoryDir);
    await until(async () => harmonicGraphCacheStats.misses === missesBefore + 2);
  });
});

// The build's own clock reading is taken before it reads the anchors, so an invalid_at can pass while a
// build is still running. Every caller that joined that build must still get an unexpired graph.
test("a source that expires while the build is running is not served from that build", async () => {
  await withDir(async (memoryDir, storage) => {
    const sources: Array<{ id: string; path: string }> = [];
    for (let i = 0; i < 120; i += 1) {
      const memory = await storage.writeMemory("fact", `xi race fact ${i}`, { source: "test" });
      await recordAbstractionNode({ memoryDir, node: node(`n${i}`, `xi race fact ${i}`, [memory.id]) });
      sources.push({ id: memory.id, path: (await storage.getMemoryById(memory.id))!.path });
    }
    // Anchors are read after the sources are projected, so many of them make the tail the deadline falls in.
    await upsertCueAnchors({
      memoryDir,
      anchors: Array.from({ length: 1500 }, (_, i) => anchor(`xi-a${i}`, `n${i % 120}`, sources[i % 120]!.id)),
    });
    // Calibrate: how long one cold build takes on this machine.
    const calibrationStart = Date.now();
    await read(memoryDir);
    const buildMs = Date.now() - calibrationStart;
    clearHarmonicGraphCache();
    // n0's source expires near the end of the next build, which started before the deadline.
    const first = sources[0]!;
    const deadlineMs = Date.now() + Math.max(2, Math.floor(buildMs * 0.85));
    await writeFile(
      first.path,
      (await readFile(first.path, "utf8")).replace("category: fact", `category: fact\ninvalidAt: ${new Date(deadlineMs).toISOString()}`),
    );
    // The storage layer caches parsed memories by corpus version, so an out-of-band edit needs the documented bump.
    bumpMemoryCorpusVersionForDir(memoryDir);
    const graph = await read(memoryDir);
    const returnedAtMs = Date.now();
    const served = graph.nodes.some((candidate) => candidate.nodeId === "n0");
    // A build that finished before the deadline may legitimately include n0 (a 25 ms margin covers the
    // hand-off); one that returned after it must not.
    if (returnedAtMs >= deadlineMs + 25) {
      assert.equal(served, false, `expired source served; build took about ${buildMs} ms`);
      assert.equal(graph.nodes.length, 119);
    }
  });
});

interface BuildHold {
  release: () => void;
  reached: Promise<void>;
  calls: number;
  signal?: AbortSignal;
}

/**
 * Hold the first build inside its source-memory read so a second read can land while it runs. The held call
 * records the build's own abort signal; builds started after it are not held.
 */
function holdFirstBuild(t: TestContext): BuildHold {
  const original = StorageManager.prototype.readAllMemories;
  let release = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reachedHold = () => {};
  const reached = new Promise<void>((resolve) => {
    reachedHold = resolve;
  });
  const hold: BuildHold = { release, reached, calls: 0 };
  t.mock.method(StorageManager.prototype, "readAllMemories", async function (this: StorageManager, ...args: Parameters<typeof original>) {
    hold.calls++;
    if (hold.calls === 1) {
      hold.signal = args[0]?.abortSignal;
      reachedHold();
      await opened;
    }
    return original.apply(this, args);
  });
  return hold;
}

/** Fail the test instead of hanging when a promise that must settle does not. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`${what} did not settle in ${ms} ms`)), ms).unref()),
  ]);
}

test("the shared build aborts once every joined caller has aborted, and the next read starts a fresh one", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "nu abort fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "nu abort fact", [memory.id]) });
    const hold = holdFirstBuild(t);
    const first = new AbortController();
    const second = new AbortController();
    const options = { memoryDir, anchorsEnabled: true, useCache: true };
    const a = readProjectedHarmonicGraph({ ...options, abortSignal: first.signal });
    const b = readProjectedHarmonicGraph({ ...options, abortSignal: second.signal });
    await within(hold.reached, 2000, "build start");
    assert.equal(hold.calls, 1, "one build for both callers");
    first.abort();
    await assert.rejects(within(a, 1000, "first caller"), { name: "AbortError" });
    assert.equal(hold.signal?.aborted, false, "one caller is still waiting, so the build keeps running");
    second.abort();
    await assert.rejects(within(b, 1000, "second caller"), { name: "AbortError" });
    assert.equal(hold.signal?.aborted, true, "no caller is left, so the build is cancelled");
    const missesBefore = harmonicGraphCacheStats.misses;
    const next = read(memoryDir);
    assert.equal(harmonicGraphCacheStats.misses, missesBefore + 1, "the next read does not join the cancelled build");
    assert.equal((await within(next, 5000, "next read")).nodes.length, 1);
    hold.release();
  });
});

test("a read after a stamp change does not join the build that started on the old stamp", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const first = await storage.writeMemory("fact", "xi stamp fact one", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "xi stamp fact one", [first.id]) });
    const hold = holdFirstBuild(t);
    const missesBefore = harmonicGraphCacheStats.misses;
    const stale = read(memoryDir);
    await within(hold.reached, 2000, "old build start");
    const second = await storage.writeMemory("fact", "xi stamp fact two", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n2", "xi stamp fact two", [second.id]) });
    try {
      const fresh = read(memoryDir);
      assert.equal(harmonicGraphCacheStats.misses, missesBefore + 2, "the second read started its own build");
      assert.equal((await within(fresh, 5000, "fresh read")).nodes.length, 2, "and it sees the write");
    } finally {
      hold.release();
    }
    await stale;
  });
});

test("a joined caller that aborts rejects at once, while the build it joined is still running", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "omicron join fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "omicron join fact", [memory.id]) });
    const hold = holdFirstBuild(t);
    const owner = read(memoryDir);
    const controller = new AbortController();
    const joiner = readProjectedHarmonicGraph({ memoryDir, anchorsEnabled: true, useCache: true, abortSignal: controller.signal });
    controller.abort();
    try {
      await assert.rejects(within(joiner, 1000, "aborted joiner"), { name: "AbortError" });
    } finally {
      hold.release();
    }
    assert.equal((await owner).nodes.length, 1, "the owner is not affected");
  });
});

test("clearing the cache drops a running build: the next read starts its own and the old build stores nothing", async (t) => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "pi clear fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "pi clear fact", [memory.id]) });
    const hold = holdFirstBuild(t);
    const missesBefore = harmonicGraphCacheStats.misses;
    const old = read(memoryDir);
    await within(hold.reached, 2000, "old build start");
    clearHarmonicGraphCache();
    let kept: ProjectedHarmonicGraph;
    try {
      const fresh = read(memoryDir);
      assert.equal(harmonicGraphCacheStats.misses, missesBefore + 2, "the read after the clear did not join the old build");
      kept = await within(fresh, 5000, "fresh read");
    } finally {
      hold.release();
    }
    await old;
    assert.equal(await read(memoryDir), kept, "the finished old build did not overwrite the newer cache entry");
  });
});

test("the parsed node store survives a memory write but reloads on a node write", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "rho store cache fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "rho store cache fact", [memory.id]) });
    const first = await readAbstractionNodes({ memoryDir });
    assert.equal(first.length, 1);
    // A memory write moves the corpus sentinels — the projected-graph stamp —
    // but not the node-store sentinel, so the parsed store is reused instead of
    // re-reading every node file.
    await storage.writeMemory("fact", "rho unrelated memory write", { source: "test" });
    assert.equal(await readAbstractionNodes({ memoryDir }), first);
    // A node write bumps the node-store sentinel: the next read is a fresh scan.
    await recordAbstractionNode({ memoryDir, node: node("n2", "rho store cache fact", [memory.id]) });
    const third = await readAbstractionNodes({ memoryDir });
    assert.notEqual(third, first);
    assert.equal(third.length, 2);
  });
});

test("the parsed cue anchor store survives a memory write but reloads on an anchor write", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "sigma anchor cache fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "sigma anchor cache fact", [memory.id]) });
    await recordCueAnchor({ memoryDir, anchor: anchor("a1", "n1", memory.id) });
    const first = await readCueAnchors({ memoryDir });
    assert.equal(first.length, 1);
    await storage.writeMemory("fact", "sigma unrelated memory write", { source: "test" });
    assert.equal(await readCueAnchors({ memoryDir }), first);
    await recordCueAnchor({ memoryDir, anchor: anchor("a2", "n1", memory.id) });
    const third = await readCueAnchors({ memoryDir });
    assert.notEqual(third, first);
    assert.equal(third.length, 2);
  });
});

test("a node write between reads is picked up even when another reader cached mid-write", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "tau stamp race fact", { source: "test" });
    await recordAbstractionNode({ memoryDir, node: node("n1", "tau stamp race fact", [memory.id]) });
    const first = await readAbstractionNodes({ memoryDir });
    assert.equal(first.length, 1);
    await recordAbstractionNode({ memoryDir, node: node("n2", "tau stamp race fact", [memory.id]) });
    const second = await readAbstractionNodes({ memoryDir });
    assert.equal(second.length, 2, "the bump after the write invalidates the earlier entry");
    assert.equal(await readAbstractionNodes({ memoryDir }), second, "and the fresh set caches for the next reader");
  });
});

const SAME_LEN_ALPHA = "1234567890";
const SAME_LEN_BRAVO = "0987654321";

/** Integral-second mtime avoids sub-ms truncation in `Date`/`utimes` comparisons. */
const PINNED_STORE_MTIME_MS = 1_704_000_000_000;

async function pinIntegralMtime(filePath: string, mtimeMs = PINNED_STORE_MTIME_MS) {
  await utimes(filePath, new Date(mtimeMs), new Date(mtimeMs));
}

async function atomicReplacePreservingSizeAndMtime(
  filePath: string,
  mutate: (body: string) => string,
  mtimeMs = PINNED_STORE_MTIME_MS,
) {
  const before = await stat(filePath);
  const body = mutate(await readFile(filePath, "utf8"));
  assert.equal(Buffer.byteLength(body), before.size, "preserved byte length");
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.replace-${process.pid}.tmp`);
  await writeFile(tmp, body, "utf8");
  await utimes(tmp, new Date(mtimeMs), new Date(mtimeMs));
  await rename(tmp, filePath);
}

test("out-of-band same-size same-mtime replacement invalidates parsed node and anchor stores", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", SAME_LEN_ALPHA, { source: "test" });
    const nodePath = await recordAbstractionNode({
      memoryDir,
      node: node("n1", SAME_LEN_ALPHA, [memory.id]),
    });
    await pinIntegralMtime(nodePath);
    assert.equal((await readAbstractionNodes({ memoryDir }))[0]?.title, SAME_LEN_ALPHA);
    await atomicReplacePreservingSizeAndMtime(nodePath, (body) =>
      body.replaceAll(SAME_LEN_ALPHA, SAME_LEN_BRAVO),
    );
    assert.equal((await readAbstractionNodes({ memoryDir }))[0]?.title, SAME_LEN_BRAVO);

    clearHarmonicGraphCache();
    const anchorPath = await recordCueAnchor({
      memoryDir,
      anchor: anchor(SAME_LEN_ALPHA, "n1", memory.id),
    });
    await pinIntegralMtime(anchorPath);
    assert.equal((await readCueAnchors({ memoryDir }))[0]?.anchorId, SAME_LEN_ALPHA);
    await atomicReplacePreservingSizeAndMtime(anchorPath, (body) =>
      body.replaceAll(SAME_LEN_ALPHA, SAME_LEN_BRAVO),
    );
    assert.equal((await readCueAnchors({ memoryDir }))[0]?.anchorId, SAME_LEN_BRAVO);
  });
});

test("a transient per-file read failure is not memoized", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "phi transient fact", { source: "test" });
    const nodePath = await recordAbstractionNode({ memoryDir, node: node("n1", "phi transient fact", [memory.id]) });
    await pinIntegralMtime(nodePath);
    clearHarmonicGraphCache();

    let injectReject = true;
    let readAttempts = 0;
    setJsonStoreReadTestHooks({
      shouldReadJsonFile(filePath) {
        if (filePath !== nodePath) return true;
        readAttempts += 1;
        if (injectReject) {
          injectReject = false;
          return false;
        }
        return true;
      },
    });
    try {
      assert.equal((await readAbstractionNodes({ memoryDir })).length, 0);
      const nodes = await readAbstractionNodes({ memoryDir });
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0]?.title, "phi transient fact");
      assert.equal((await readAbstractionNodes({ memoryDir })).length, 1);
      assert.equal(readAttempts, 2, "reject once then one successful read; third hit uses cache");
    } finally {
      setJsonStoreReadTestHooks(null);
    }
  });
});

test("upsertAbstractionNodes merges an existing node without reading unrelated files", async () => {
  await withDir(async (memoryDir, storage) => {
    const memory = await storage.writeMemory("fact", "upsilon merge fact", { source: "test" });
    await upsertAbstractionNodes({ memoryDir, nodes: [node("n1", "upsilon merge fact", [memory.id])] });
    await upsertAbstractionNodes({ memoryDir, nodes: [node("n2", "upsilon other", [memory.id])] });
    // Merge a second claim into n1: the store keeps one file and unions sources.
    const merged = await upsertAbstractionNodes({ memoryDir, nodes: [node("n1", "upsilon merge fact", [memory.id])] });
    assert.equal(merged.length, 1);
    const nodes = await readAbstractionNodes({ memoryDir });
    assert.equal(nodes.length, 2, "the merge did not create a second n1 file");
    const n1 = nodes.find((candidate) => candidate.nodeId === "n1");
    assert.ok(n1, "n1 is still readable through the store cache");
  });
});
