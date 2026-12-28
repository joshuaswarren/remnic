/**
 * Graph ingest append benchmark — the entity-sibling fan in
 * `GraphIndex.onMemoryWritten`.
 *
 * Three arms write the same entity edge fan into a fresh memoryDir:
 *
 *   - `per-edge`: the previous onMemoryWritten path verbatim — one
 *     `appendEdge` per edge, each paying ensureGraphsDir + a full
 *     withGraphWriteLock round-trip (exclusive lock create, heartbeat
 *     timer, assertGraphLockHeld, appendFile, unlink) + one event emit.
 *
 *   - `batched`: `appendEdges` — one lock acquisition and one appendFile
 *     per graph type for the whole fan.
 *
 *   - `onMemoryWritten`: the real ingest entry point end-to-end
 *     (edge build + batched flush + incremental edge-cache accounting).
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: the batched file must be byte-identical to the per-edge file.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-graph-append.ts
 *        [--edges=N] [--reps=N] [--label=NAME]
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  type GraphConfig,
  type GraphEdge,
  GraphIndex,
  appendEdge,
  appendEdges,
  graphFilePath,
} from "../src/graph.js";

interface Options {
  edges: number;
  reps: number;
  label: string;
}

function positiveInt(name: string, value: string | undefined, max: number): number {
  if (value === undefined || value === "") throw new Error(`--${name} needs a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}, got "${value}"`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { edges: 200, reps: 5, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "edges") options.edges = positiveInt(key, value, 100_000);
    else if (key === "reps") options.reps = positiveInt(key, value, 50);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else throw new Error(`unknown option --${key}`);
  }
  return options;
}

function now(): bigint {
  return process.hrtime.bigint();
}

function msSince(start: bigint): number {
  return Number(now() - start) / 1e6;
}

function makeEdges(memoryPath: string, count: number, rep: number): GraphEdge[] {
  return Array.from({ length: count }, (_, i) => ({
    from: memoryPath,
    to: `facts/sibling-${rep}-${i}.md`,
    type: "entity",
    weight: 1.0,
    label: "Acme",
    ts: "2026-01-01T00:00:00.000Z",
  }));
}

function makeGraphConfig(): GraphConfig {
  return {
    multiGraphMemoryEnabled: true,
    entityGraphEnabled: true,
    timeGraphEnabled: false,
    causalGraphEnabled: false,
    maxGraphTraversalSteps: 2,
    graphActivationDecay: 0.5,
    maxEntityGraphEdgesPerMemory: 100_000,
    graphLateralInhibitionEnabled: false,
    graphLateralInhibitionBeta: 0,
    graphLateralInhibitionTopM: 0,
    graphTraversalConfidenceFloor: 0.2,
    graphTraversalPageRankIterations: 0,
    graphEdgeCacheIncrementalEnabled: true,
  };
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-bench-graph-append-"));
  try {
    const perEdgeDir = path.join(dir, "per-edge");
    const batchedDir = path.join(dir, "batched");
    const hookDir = path.join(dir, "hook");
    const hookGraph = new GraphIndex(hookDir, makeGraphConfig());

    interface ArmTimes {
      perEdge: number[];
      batched: number[];
      hook: number[];
    }
    const times: ArmTimes = { perEdge: [], batched: [], hook: [] };
    for (let rep = 0; rep < options.reps; rep += 1) {
      const edges = makeEdges(`facts/m-${rep}.md`, options.edges, rep);
      const siblings = edges.map((edge) => edge.to);

      let start = now();
      for (const edge of edges) await appendEdge(perEdgeDir, edge);
      times.perEdge.push(msSince(start));

      start = now();
      await appendEdges(batchedDir, edges);
      times.batched.push(msSince(start));

      start = now();
      await hookGraph.onMemoryWritten({
        memoryPath: `facts/m-${rep}.md`,
        entityRef: "Acme",
        content: "",
        created: "2026-01-01T00:00:00.000Z",
        entitySiblings: siblings,
        graphCapsOverride: {
          entityGraph: true,
          timeGraph: false,
          causalGraph: false,
          multiGraphMemory: true,
        },
      });
      times.hook.push(msSince(start));
    }

    const median = (xs: number[]): number => {
      const sorted = [...xs].sort((a, b) => a - b);
      // SAFETY: reps >= 1 by positiveInt, so sorted is non-empty.
      return sorted[Math.floor(sorted.length / 2)]!;
    };
    const perEdgeBody = await readFile(graphFilePath(perEdgeDir, "entity"), "utf8");
    const batchedBody = await readFile(graphFilePath(batchedDir, "entity"), "utf8");
    const report = {
      label: options.label,
      edges_per_rep: options.edges,
      reps: options.reps,
      parity_identical: perEdgeBody === batchedBody,
      ms_median: {
        per_edge_locks: Number(median(times.perEdge).toFixed(3)),
        batched_locks: Number(median(times.batched).toFixed(3)),
        on_memory_written: Number(median(times.hook).toFixed(3)),
      },
      speedup_batched: Number((median(times.perEdge) / median(times.batched)).toFixed(2)),
    };
    if (!report.parity_identical) {
      throw new Error("PARITY FAILURE: batched file differs from the per-edge file");
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
