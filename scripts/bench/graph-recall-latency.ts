/**
 * Graph-recall latency by graph size: one warm `GraphIndex`, many traversals.
 *
 * Run from the repo root (sizes are memory counts, default 20000 and 141000):
 *   node --conditions=remnic-source --import tsx scripts/bench/graph-recall-latency.ts [size...]
 *
 * It uses only the public `GraphIndex` API, so the same file measures any
 * revision. `withinDeadline` counts how many of six recalls got graph results
 * when each had that long.
 *
 * A measuring tool run by hand, not a CI gate: it asserts nothing and always
 * exits 0 after measuring. It times only `GraphIndex.spreadingActivation` on a
 * synthetic graph, not a whole recall, and the figures depend on host load, so
 * compare two revisions on one host in interleaved runs.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "../../packages/remnic-core/src/config.js";
import { type GraphEdge, GraphIndex, graphFilePath, graphsDir } from "../../packages/remnic-core/src/graph.js";

const TRAVERSALS = 40;
const SEEDS_PER_RECALL = 8;
const ENTITIES = 128;

const sizes = process.argv.slice(2).map(Number);
if (sizes.some((size) => !Number.isSafeInteger(size) || size < SEEDS_PER_RECALL)) {
  console.error(`sizes must be whole numbers of at least ${SEEDS_PER_RECALL}`);
  process.exit(2);
}

function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(share * sorted.length) - 1].toFixed(1));
}

async function measure(memories: number) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-bench-"));
  try {
    const node = (index: number) => `facts/2026-01-01/fact-${String(index).padStart(36, "0")}.md`;
    const row = (type: GraphEdge["type"], from: number, to: number, label: string): string =>
      JSON.stringify({ from: node(from), to: node(to), type, weight: 1, label, ts: "2026-01-01T00:00:00.000Z" });
    const time: string[] = [];
    const entity: string[] = [];
    for (let i = 1; i < memories; i += 1) {
      time.push(row("time", i - 1, i, `thread-${i >> 5}`));
      if (i >= ENTITIES) entity.push(row("entity", i, i - ENTITIES, `entity-${i % ENTITIES}`));
    }
    await mkdir(graphsDir(memoryDir), { recursive: true });
    await writeFile(graphFilePath(memoryDir, "time"), `${time.join("\n")}\n`);
    await writeFile(graphFilePath(memoryDir, "entity"), `${entity.join("\n")}\n`);

    const graph = new GraphIndex(memoryDir, parseConfig({ memoryDir, multiGraphMemoryEnabled: true }));
    const seeds = (recall: number) =>
      Array.from({ length: SEEDS_PER_RECALL }, (_, k) => node((recall * 7_919 + k * 104_729) % memories));
    const coldStart = performance.now();
    await graph.spreadingActivation(seeds(0));
    const coldMs = Math.round(performance.now() - coldStart);

    const warm: number[] = [];
    for (let recall = 1; recall <= TRAVERSALS; recall += 1) {
      const start = performance.now();
      await graph.spreadingActivation(seeds(recall));
      warm.push(performance.now() - start);
    }

    const withinDeadline: Record<string, number> = {};
    for (const deadlineMs of [100, 250, 500]) {
      let answered = 0;
      for (let recall = 1; recall <= 6; recall += 1) {
        const found = await graph.spreadingActivation(seeds(recall), undefined, { deadlineAtMs: Date.now() + deadlineMs });
        if (found.length > 0) answered += 1;
      }
      withinDeadline[`${deadlineMs}ms`] = answered;
    }
    return {
      memories, edges: time.length + entity.length, coldMs,
      warmP50Ms: percentile(warm, 0.5), warmP95Ms: percentile(warm, 0.95), withinDeadline,
    };
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

for (const size of sizes.length > 0 ? sizes : [20_000, 141_000]) {
  console.log(JSON.stringify(await measure(size)));
}
