/**
 * How long does a harmonic graph rebuild block the main thread?
 *
 * Every memory write makes the cached graph stale. The next recall is answered from the stale graph while a new one
 * is built behind it, on the same thread. This writes, recalls and rebuilds on a synthetic store, and reports the
 * longest block, the recall times and a hash of the ranked answers. Equal hashes mean equal ranking.
 *
 * Run from the repo root (defaults: 7096 nodes, 23693 anchors, 14417 sources, 153966 projection rows, 8 rounds):
 *   node --conditions=remnic-source --import tsx scripts/bench/harmonic-rebuild-stall.ts [scale] [rounds]
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { recordAbstractionNode } from "../../packages/remnic-core/src/abstraction-nodes.js";
import {
  clearHarmonicGraphCache,
  readProjectedHarmonicGraph,
  searchHarmonicRetrieval,
  settleHarmonicGraphBuilds,
} from "../../packages/remnic-core/src/harmonic-retrieval.js";
import { rebuildMemoryProjection } from "../../packages/remnic-core/src/maintenance/rebuild-memory-projection.js";
import { bumpMemoryCorpusVersionForDir } from "../../packages/remnic-core/src/memory-corpus-version.js";
import { getMemoryProjectionPath } from "../../packages/remnic-core/src/memory-projection-store.js";
import { openBetterSqlite3 } from "../../packages/remnic-core/src/runtime/better-sqlite.js";
import { StorageManager } from "../../packages/remnic-core/src/storage.js";

const scale = Number(process.argv[2] ?? 1);
const rounds = Number(process.argv[3] ?? 8);
const size = (n: number) => Math.max(1, Math.round(n * scale));
const NODES = size(7096), ANCHORS = size(23693), SOURCES = size(14417), ROWS = size(153966), DAYS = 258;

let seed = 7;
const random = (n: number) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return (seed >> 8) % n;
};
const words = Array.from({ length: 9000 }, (_, i) => `${"kestrel marble lantern orbit velvet quartz harbor".split(" ")[i % 7]}${i.toString(36)}`);
const text = (count: number) => Array.from({ length: count }, () => words[random(random(words.length) + 1)]).join(" ");
const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + (i % DAYS))).toISOString().slice(0, 10);
const percentile = (xs: number[], p: number) => Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0);

async function buildStore(memoryDir: string): Promise<void> {
  const storage = new StorageManager(memoryDir);
  const template = await storage.writeMemory("fact", "TEMPLATE", { source: "bench" });
  const written = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === template.id);
  if (!written) throw new Error("template memory missing");
  const markdown = await readFile(written.path, "utf8");
  await rm(written.path);
  for (let d = 0; d < DAYS; d++) await mkdir(path.join(memoryDir, "facts", day(d)), { recursive: true });
  for (let start = 0; start < SOURCES; start += 256) {
    await Promise.all(Array.from({ length: Math.min(256, SOURCES - start) }, (_, k) => {
      const id = `fact-bench-${start + k}`;
      const body = markdown.replaceAll(template.id, id).replace("TEMPLATE", text(40));
      return writeFile(path.join(memoryDir, "facts", day(start + k), `${id}.md`), body);
    }));
  }
  const node = {
    schemaVersion: 1 as const, nodeId: "node-0", recordedAt: `${day(0)}T00:00:00.000Z`, sessionKey: "bench",
    kind: "topic" as const, abstractionLevel: "meso" as const, title: "t", summary: "s", sourceMemoryIds: ["fact-bench-0"],
  };
  const nodePath = await recordAbstractionNode({ memoryDir, node });
  const nodesRoot = path.dirname(path.dirname(nodePath));
  for (let d = 0; d < DAYS; d++) await mkdir(path.join(nodesRoot, day(d)), { recursive: true });
  const nodeTags: string[][] = [];
  for (let start = 0; start < NODES; start += 256) {
    await Promise.all(Array.from({ length: Math.min(256, NODES - start) }, (_, k) => {
      const i = start + k, tags = text(5).split(" ");
      nodeTags[i] = tags;
      const sourceMemoryIds = Array.from({ length: 1 + random(4) }, (_, j) => `fact-bench-${(i * 2 + j) % SOURCES}`);
      const record = { ...node, nodeId: `node-${i}`, recordedAt: `${day(i)}T00:00:00.000Z`, title: text(5), summary: text(30), tags, entityRefs: [text(1)], sourceMemoryIds };
      return writeFile(path.join(nodesRoot, day(i), `node-${i}.json`), JSON.stringify(record));
    }));
  }
  const anchorsRoot = path.join(path.dirname(nodesRoot), "anchors", "entity");
  await mkdir(anchorsRoot, { recursive: true });
  for (let start = 0; start < ANCHORS; start += 256) {
    await Promise.all(Array.from({ length: Math.min(256, ANCHORS - start) }, (_, k) => {
      const i = start + k, ref = random(NODES), value = text(3);
      const record = {
        schemaVersion: 1, anchorId: `anchor-${i}`, anchorType: "entity", anchorValue: value, normalizedCue: value,
        recordedAt: `${day(i)}T00:00:00.000Z`, sessionKey: "bench", nodeRefs: [`node-${ref}`], tags: nodeTags[ref]?.slice(0, 2),
        sourceMemoryIdsByNodeRef: { [`node-${ref}`]: [`fact-bench-${(ref * 2) % SOURCES}`] },
      };
      return writeFile(path.join(anchorsRoot, `anchor-${i}.json`), JSON.stringify(record));
    }));
  }
  await rebuildMemoryProjection({ memoryDir, dryRun: false });
  // Rows for memories no node points at: they cost the path list, not the lookups.
  const db = openBetterSqlite3(getMemoryProjectionPath(memoryDir));
  // SAFETY: every table_info row has a text `name` column.
  const columns = (db.prepare("PRAGMA table_info(memory_current)").all() as Array<{ name: string }>).map((column) => column.name);
  const copied = columns.map((name) =>
    name === "memory_id" ? "'pad-' || n.value" : name === "path_rel" ? "'facts/' || substr(c.path_rel, 7, 10) || '/pad-' || n.value || '.md'" : `c.${name}`);
  db.prepare(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < ?)
    INSERT INTO memory_current (${columns.join(", ")})
    SELECT ${copied.join(", ")} FROM n JOIN memory_current c ON c.memory_id = 'fact-bench-' || (n.value % ?)`).run(Math.max(1, ROWS - SOURCES), SOURCES);
  db.close();
}

const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-harmonic-bench-"));
try {
  await buildStore(memoryDir);
  // Invalid records are skipped without an error, so an unchecked store could measure an empty graph.
  const graph = await readProjectedHarmonicGraph({ memoryDir, anchorsEnabled: true });
  if (graph.nodes.length !== NODES || graph.anchors.length !== ANCHORS) {
    throw new Error(`the graph has ${graph.nodes.length} of ${NODES} nodes and ${graph.anchors.length} of ${ANCHORS} anchors`);
  }
  clearHarmonicGraphCache();
  const queries = Array.from({ length: rounds }, () => text(12));
  const search = (query: string) => searchHarmonicRetrieval({
    memoryDir, query, maxResults: 10, anchorsEnabled: true, useGraphCache: true, graphCacheTtlMs: 1_800_000, waitBudgetMs: 0,
  });
  const coldStart = performance.now();
  await search(queries[0] ?? "");
  const coldMs = Math.round(performance.now() - coldStart);

  const hash = createHash("sha256");
  let anchorMatches = 0;
  const blocks: number[] = [], worst: number[] = [], stale: number[] = [], fresh: number[] = [], rebuilds: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    blocks.push(now - last);
    last = now;
  }, 1);
  for (const query of queries) {
    await sleep(20);
    blocks.length = 0;
    bumpMemoryCorpusVersionForDir(memoryDir);
    const started = performance.now();
    await search(query);
    stale.push(performance.now() - started);
    await settleHarmonicGraphBuilds();
    rebuilds.push(performance.now() - started);
    await sleep(20);
    const again = performance.now();
    const results = await search(query);
    fresh.push(performance.now() - again);
    await sleep(20);
    worst.push(Math.max(...blocks));
    hash.update(JSON.stringify(results));
    anchorMatches += results.reduce((sum, result) => sum + result.matchedAnchors.length, 0);
  }
  clearInterval(timer);
  console.log(JSON.stringify({
    nodes: NODES, anchors: ANCHORS, sources: SOURCES, projectionRows: ROWS, rounds, coldMs,
    longestBlockMs: { p50: percentile(worst, 0.5), max: percentile(worst, 1) },
    recallWhileRebuildingMs: { p50: percentile(stale, 0.5), max: percentile(stale, 1) },
    recallAfterRebuildMs: { p50: percentile(fresh, 0.5), max: percentile(fresh, 1) },
    rebuildMs: percentile(rebuilds, 0.5), rssMb: Math.round(process.memoryUsage().rss / 1e6),
    anchorMatches, answers: hash.digest("hex").slice(0, 16),
  }));
} finally {
  await rm(memoryDir, { recursive: true, force: true });
}
