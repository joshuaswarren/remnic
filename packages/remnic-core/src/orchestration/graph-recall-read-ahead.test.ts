import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { parseConfig } from "../config.js";
import { GraphIndex } from "../graph.js";
import { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";
import { GraphRecallCoordinator } from "./graph-recall-coordinator.js";

const CANDIDATES = 24;

/** A graph that expands one seed to `CANDIDATES` memories, best first, with a hook on each node read. */
async function makeExpansion(
  t: TestContext,
  graphPathScoring: boolean,
  onRead: (rank: number) => Promise<void>,
  onUse: (rank: number) => void = () => undefined,
) {
  // Node reads refuse a root reached through a symlink, which some temp directories are.
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "remnic-graph-read-ahead-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  for (let i = 0; i <= CANDIDATES; i += 1) {
    await storage.writeMemory("fact", `graph memory ${i}`, { source: "test" });
  }
  const paths = (await storage.readAllMemories()).map((memory) => memory.path);
  const [seedPath, ...candidatePaths] = paths;
  const relative = (file: string) => path.relative(dir, file).split(path.sep).join("/");
  const readMemoryByPath = storage.readMemoryByPath.bind(storage);
  storage.readMemoryByPath = async (file: string): Promise<MemoryFile | null> => {
    const rank = candidatePaths.indexOf(file);
    await onRead(rank);
    const memory = await readMemoryByPath(file);
    if (!memory) return null;
    const { content } = memory;
    return Object.defineProperty(memory, "content", {
      get: () => {
        onUse(rank);
        return content;
      },
    });
  };
  const config = parseConfig({
    memoryDir: dir,
    multiGraphMemoryEnabled: true,
    graphRecallEnabled: true,
    graphPathScoring: { enabled: graphPathScoring },
  });
  const graphIndex = new GraphIndex(dir, config);
  graphIndex.spreadingActivation = async () =>
    candidatePaths.map((file, rank) => ({
      path: relative(file),
      score: 1 - rank / 100,
      seed: relative(seedPath),
      hopDepth: 1,
      decayedWeight: 1,
      graphType: "entity",
      edgeConfidence: 1,
    }));
  const coordinator = new GraphRecallCoordinator({
    getConfig: () => config,
    getStorage: () => storage,
    storageFor: async () => storage,
    graphIndexFor: () => graphIndex,
    namespaceFromPath: () => "default",
    resolveColdQmdResultForRecall: async () => null,
    storageForAbsoluteQmdResultPath: async () => ({ storage, dir, namespace: "default" }),
    readQmdResultMemory: async (file) => readMemoryByPath(file),
  });
  return {
    candidatePaths,
    expand: (deadlineAtMs?: number) =>
      coordinator.expandResultsViaGraph({
        deadlineAtMs,
        memoryResults: [{ docid: "seed", path: seedPath, snippet: "seed", score: 0.5, namespace: "default" }],
        recallNamespaces: ["default"],
        recallResultLimit: 5,
      }),
  };
}

test("graph candidates keep rank order and the cap when their reads finish out of order", async (t) => {
  let active = 0;
  let peak = 0;
  const reads: number[] = [];
  const { candidatePaths, expand } = await makeExpansion(t, false, async (rank) => {
    reads.push(rank);
    active += 1;
    peak = Math.max(peak, active);
    // Later ranks in each group of eight finish first.
    await delay((8 - (rank % 8)) * 3);
    active -= 1;
  });
  const { expandedPaths } = await expand();
  assert.deepEqual(expandedPaths.map((entry) => entry.path), candidatePaths.slice(0, 10));
  assert.ok(peak > 1, "reads overlap");
  assert.ok(peak <= 8, `at most eight reads at once, saw ${peak}`);
  // Every candidate was usable, so nothing past the cap was read.
  assert.deepEqual([...reads].sort((a, b) => a - b), Array.from({ length: 10 }, (_, rank) => rank));
});

test("when several reads fail, the best-ranked failure is reported and the rest stay handled", async (t) => {
  const { expand } = await makeExpansion(t, false, async (rank) => {
    if (rank >= 3) throw new Error(`disk error at rank ${rank}`);
  });
  let unhandled = 0;
  const countUnhandled = () => {
    unhandled += 1;
  };
  process.on("unhandledRejection", countUnhandled);
  t.after(() => process.off("unhandledRejection", countUnhandled));
  await assert.rejects(expand(), /disk error at rank 3/);
  await delay(20);
  assert.equal(unhandled, 0);
});

test("a read-ahead that failed does not cost the candidates kept before the deadline", async (t) => {
  let now = Date.now();
  const deadlineAtMs = now + 60_000;
  const { candidatePaths, expand } = await makeExpansion(
    t,
    false,
    async (rank) => {
      if (rank === 1) throw new Error("disk error at rank 1");
      await delay(10);
    },
    // Time runs out while rank 0 is being kept, after its own deadline check.
    () => {
      now = deadlineAtMs;
    },
  );
  t.mock.method(Date, "now", () => now);
  const { expandedPaths } = await expand(deadlineAtMs);
  assert.deepEqual(expandedPaths.map((entry) => entry.path), [candidatePaths[0]]);
});

test("path scoring reads its candidates ahead too", async (t) => {
  let active = 0;
  let peak = 0;
  const { candidatePaths, expand } = await makeExpansion(t, true, async () => {
    active += 1;
    peak = Math.max(peak, active);
    await delay(5);
    active -= 1;
  });
  const { expandedPaths } = await expand();
  assert.equal(expandedPaths[0]?.path, candidatePaths[0]);
  assert.ok(peak > 1 && peak <= 8, `between two and eight reads at once, saw ${peak}`);
});

for (const graphPathScoring of [false, true]) {
  test(`a read ahead that fails after the deadline keeps the accepted results (path scoring ${graphPathScoring})`, async (t) => {
    const startedAt = Date.now();
    const deadlineAtMs = startedAt + 60_000;
    let expired = false;
    let finishFirstRead = () => {};
    const firstRead = new Promise<void>((resolve) => {
      finishFirstRead = resolve;
    });
    const { candidatePaths, expand } = await makeExpansion(
      t,
      graphPathScoring,
      async (rank) => {
        if (rank !== 1) return;
        await firstRead;
        // The first candidate is judged before any timer can fire.
        await delay(10);
        expired = true;
        throw new Error("disk error after the deadline");
      },
      (rank) => {
        if (rank === 0) finishFirstRead();
      },
    );
    t.mock.method(Date, "now", () => (expired ? deadlineAtMs + 1 : startedAt));
    const { expandedPaths } = await expand(deadlineAtMs);
    assert.deepEqual(expandedPaths.map((entry) => entry.path), candidatePaths.slice(0, 1));
  });
}
