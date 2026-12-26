/**
 * Graph-recall latency by graph size: one warm `GraphIndex`, many traversals.
 *
 * Run from the repo root (sizes are memory counts, default 20000 and 141000):
 *   node --conditions=remnic-source --import tsx scripts/bench/graph-recall-latency.ts [--queries=N] [--record-paths] [size...]
 *
 * It uses only the public `GraphIndex` API, so the same file measures any
 * revision. `withinDeadline` counts how many of six recalls got graph results
 * when each had that long.
 *
 * A measuring tool run by hand, not a CI gate. It times only
 * `GraphIndex.spreadingActivation` on a synthetic graph, not a whole recall.
 * Compare A/B/B/A on one host with the same arguments and benchmark source.
 * `warmResultSha256` fingerprints all timed results (including score/order and
 * optional paths); serialization and hashing are outside each query's timers.
 * Report wall time separately from process CPU time, which is less sensitive
 * to time the process spends waiting to be scheduled on a busy host.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "../../packages/remnic-core/src/config.js";
import { type GraphEdge, GraphIndex, graphFilePath, graphsDir } from "../../packages/remnic-core/src/graph.js";

const WARMUP = 80;
const SEEDS_PER_RECALL = 8;
const ENTITIES = 128;

const args = process.argv.slice(2);
const recordPaths = args.includes("--record-paths");
const queries = Number(args.find((arg) => arg.startsWith("--queries="))?.slice("--queries=".length) ?? 40);
const sizes = args.filter((arg) => arg !== "--record-paths" && !arg.startsWith("--queries=")).map(Number);
if (
  !Number.isSafeInteger(queries) || queries < 1 ||
  sizes.some((size) => !Number.isSafeInteger(size) || size < SEEDS_PER_RECALL)
) {
  console.error(`queries must be a positive integer; sizes must be whole numbers of at least ${SEEDS_PER_RECALL}`);
  process.exit(2);
}

function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(share * sorted.length) - 1].toFixed(3));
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
    await graph.spreadingActivation(seeds(0), undefined, { recordPaths });
    const coldMs = Math.round(performance.now() - coldStart);
    for (let recall = 1; recall <= WARMUP; recall += 1) {
      await graph.spreadingActivation(seeds(recall), undefined, { recordPaths });
    }

    const warm: number[] = [];
    const digest = createHash("sha256");
    let warmCandidates = 0;
    let warmCpuUs = 0;
    for (let recall = WARMUP + 1; recall <= WARMUP + queries; recall += 1) {
      const querySeeds = seeds(recall);
      const cpuStart = process.cpuUsage();
      const start = performance.now();
      const found = await graph.spreadingActivation(querySeeds, undefined, { recordPaths });
      const elapsedMs = performance.now() - start;
      const cpu = process.cpuUsage(cpuStart);
      warm.push(elapsedMs);
      warmCpuUs += cpu.user + cpu.system;
      warmCandidates += found.length;
      digest.update(JSON.stringify(found)).update("\n");
    }

    const withinDeadline: Record<string, number> = {};
    for (const deadlineMs of [100, 250, 500]) {
      let answered = 0;
      for (let recall = 1; recall <= 6; recall += 1) {
        const found = await graph.spreadingActivation(seeds(recall), undefined, {
          recordPaths,
          deadlineAtMs: Date.now() + deadlineMs,
        });
        if (found.length > 0) answered += 1;
      }
      withinDeadline[`${deadlineMs}ms`] = answered;
    }
    return {
      memories,
      edges: time.length + entity.length,
      queries,
      recordPaths,
      coldMs,
      warmMeanMs: Number((warm.reduce((sum, ms) => sum + ms, 0) / queries).toFixed(3)),
      warmP50Ms: percentile(warm, 0.5),
      warmP95Ms: percentile(warm, 0.95),
      warmCpuMeanMs: Number((warmCpuUs / queries / 1000).toFixed(3)),
      warmCandidates,
      warmResultSha256: digest.digest("hex"),
      withinDeadline,
    };
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

for (const size of sizes.length > 0 ? sizes : [20_000, 141_000]) {
  console.log(JSON.stringify(await measure(size)));
}
