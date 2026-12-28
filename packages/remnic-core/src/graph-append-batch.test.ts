import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  type GraphConfig,
  type GraphEdge,
  GraphIndex,
  appendEdge,
  appendEdges,
  graphAppendStats,
  graphFilePath,
  readEdges,
} from "./graph.js";
import { GraphEdgeAppendError } from "./graph-append-error.js";

function makeGraphConfig(): GraphConfig {
  return {
    multiGraphMemoryEnabled: true,
    entityGraphEnabled: true,
    timeGraphEnabled: true,
    causalGraphEnabled: true,
    maxGraphTraversalSteps: 2,
    graphActivationDecay: 0.5,
    maxEntityGraphEdgesPerMemory: 50,
    graphLateralInhibitionEnabled: false,
    graphLateralInhibitionBeta: 0,
    graphLateralInhibitionTopM: 0,
    graphTraversalConfidenceFloor: 0.2,
    graphTraversalPageRankIterations: 0,
    graphEdgeCacheIncrementalEnabled: true,
  };
}

function makeEdge(from: string, to: string, type: GraphEdge["type"] = "entity"): GraphEdge {
  return { from, to, type, weight: 1, label: "test", ts: "2026-01-01T00:00:00.000Z" };
}

const onWriteOpts = {
  entityRef: "Acme",
  content: "the migration led to the outage",
  created: "2026-01-01T00:00:00.000Z",
  threadId: "thread-1",
};

test("appendEdges lands every edge of a type under ONE lock acquisition, in order", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-batch-"));
  try {
    const edges = Array.from({ length: 40 }, (_, i) => makeEdge("facts/a.md", `facts/b-${i}.md`));
    const before = graphAppendStats.lockAcquisitions;
    await appendEdges(memoryDir, edges);
    assert.equal(
      graphAppendStats.lockAcquisitions - before,
      1,
      "40 same-type edges must share a single write-lock acquisition",
    );
    const onDisk = await readEdges(memoryDir, "entity");
    assert.deepEqual(
      onDisk.map((edge) => edge.to),
      edges.map((edge) => edge.to),
      "on-disk line order must match batch order",
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("appendEdges pays one lock acquisition per TYPE, not per edge", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-batch-types-"));
  try {
    const edges: GraphEdge[] = [
      ...Array.from({ length: 10 }, (_, i) => makeEdge("a", `e-${i}`, "entity")),
      ...Array.from({ length: 7 }, (_, i) => makeEdge("a", `t-${i}`, "time")),
      ...Array.from({ length: 5 }, (_, i) => makeEdge("a", `c-${i}`, "causal")),
    ];
    const before = graphAppendStats.lockAcquisitions;
    await appendEdges(memoryDir, edges);
    assert.equal(graphAppendStats.lockAcquisitions - before, 3);
    assert.equal((await readEdges(memoryDir, "entity")).length, 10);
    assert.equal((await readEdges(memoryDir, "time")).length, 7);
    assert.equal((await readEdges(memoryDir, "causal")).length, 5);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("appendEdges and sequential appendEdge produce identical files", async () => {
  const dirA = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-seq-"));
  const dirB = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-batched-"));
  try {
    const edges = Array.from({ length: 12 }, (_, i) => makeEdge("facts/m.md", `facts/s-${i}.md`));
    for (const edge of edges) await appendEdge(dirA, edge);
    await appendEdges(dirB, edges);
    const seq = await readFile(graphFilePath(dirA, "entity"), "utf8");
    const batched = await readFile(graphFilePath(dirB, "entity"), "utf8");
    assert.equal(batched, seq, "batched write must be byte-identical to the sequential path");
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("onMemoryWritten fans N siblings into one entity-file lock plus one per enabled type", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-fan-"));
  try {
    const graph = new GraphIndex(memoryDir, makeGraphConfig());
    const before = graphAppendStats.lockAcquisitions;
    const appended = await graph.onMemoryWritten({
      ...onWriteOpts,
      memoryPath: "facts/new.md",
      entitySiblings: Array.from({ length: 30 }, (_, i) => `facts/sib-${i}.md`),
      recentInThread: ["facts/older.md"],
      causalPredecessor: "facts/cause.md",
    });
    // 30 sibling edges + 1 time edge + 1 causal edge, but only 3 lock
    // acquisitions — one per graph-type file the batch touched.
    assert.equal(appended.length, 32);
    assert.equal(graphAppendStats.lockAcquisitions - before, 3);
    const entity = await readEdges(memoryDir, "entity");
    assert.equal(entity.length, 30);
    assert.equal(entity[0].label, "Acme");
    const time = await readEdges(memoryDir, "time");
    assert.deepEqual(time.map((edge) => [edge.from, edge.to]), [["facts/older.md", "facts/new.md"]]);
    const causal = await readEdges(memoryDir, "causal");
    assert.equal(causal.length, 1);
    assert.equal(causal[0].label, "led to");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("onMemoryWritten failure still names the batch for surgical rollback", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-fail-"));
  try {
    // A regular file where graphsDir must be makes every lock acquisition fail.
    const graphsPath = path.dirname(graphFilePath(memoryDir, "entity"));
    await mkdir(path.dirname(graphsPath), { recursive: true });
    await writeFile(graphsPath, "not a directory");
    const graph = new GraphIndex(memoryDir, makeGraphConfig());
    const siblings = ["facts/sib-1.md", "facts/sib-2.md", "facts/sib-3.md"];
    await assert.rejects(
      graph.onMemoryWritten({
        ...onWriteOpts,
        memoryPath: "facts/new.md",
        entitySiblings: siblings,
      }),
      (err: GraphEdgeAppendError) => {
        assert.ok(err instanceof GraphEdgeAppendError);
        assert.deepEqual(
          err.appendedEdges.map((edge) => edge.to),
          siblings,
          "the error must carry the edges the batch was writing so the caller can roll them back",
        );
        return true;
      },
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("appendEdges with an empty batch is a no-op (no lock, no dirs created)", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-empty-"));
  try {
    const before = graphAppendStats.lockAcquisitions;
    await appendEdges(memoryDir, []);
    assert.equal(graphAppendStats.lockAcquisitions - before, 0);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
