/**
 * Token-lookup latency benchmark for `tools_discover` (the MCP tool-index
 * lookup) — the cached TF-IDF index from mcp-tool-search-index.ts against
 * the pre-index substring scan.
 *
 * Runs a deterministic synthetic catalogue and a fixed query set, then
 * reports mean/p50/p95 per lookup. `MCP_TOOL_LOOKUP_BUDGET_MS` is the share
 * of the sub-second recall budget a single tool-index lookup may spend;
 * `withinBudget` pins the indexed path against it. The legacy baseline
 * reproduces the pre-index `discoverMcpTools` (capability filter twice,
 * lowercase every tool name/description per query, substring scan, sort) so
 * the speedup is measurable rather than asserted.
 *
 * Run directly with `tsx packages/remnic-core/src/mcp-tool-search-bench.ts`
 * for the JSON report; `runMcpToolSearchBench()` is the programmatic entry.
 */

import { toolNameSuffix } from "./access-mcp-tool-names.js";
import type { McpTool } from "./access-mcp.js";
import type { TokenCapabilities } from "./access-token-capabilities.js";
import {
  MCP_CORE_TOOL_SUFFIXES,
  type McpToolProfile,
  advertisedMcpTools,
  capabilityFilteredMcpTools,
  discoverMcpTools,
} from "./mcp-tool-profile.js";
import { getMcpToolSearchIndex } from "./mcp-tool-search-index.js";

/** One tool-index lookup must stay well inside the <1s recall budget. */
export const MCP_TOOL_LOOKUP_BUDGET_MS = 25;

export interface LatencyStats {
  readonly iterations: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface McpToolSearchBenchResult {
  readonly catalogSize: number;
  readonly queries: readonly string[];
  readonly iterations: number;
  readonly indexBuildMs: number;
  readonly indexed: LatencyStats;
  readonly legacySubstringScan: LatencyStats;
  /** legacy mean / indexed mean; > 1 means the indexed lookup is faster. */
  readonly speedup: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
}

const CANONICAL_PREFIX = "remnic_";
const EMPTY_MIGRATED: Readonly<Record<string, string>> = {};

const CATALOG_WORDS = [
  "memory",
  "recall",
  "search",
  "store",
  "graph",
  "session",
  "transcript",
  "dreams",
  "console",
  "timeline",
  "entity",
  "question",
  "work",
  "board",
  "briefing",
  "corpus",
  "observation",
  "correction",
  "contradiction",
  "digest",
] as const;

const DESCRIPTION_SENTENCES = [
  "Read and write remembered facts for the active session.",
  "Search the long-term memory store with keyword and semantic matching.",
  "Inspect the graph layer and return linked entities for a query.",
  "List transcript turns captured for a session timeline.",
  "Refresh derived views after a write so recall stays warm.",
  "Summarize recent observations into a daily digest.",
] as const;

/** mulberry32 — identical bench input across runs (the catalogue is synthetic). */
function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Synthetic catalogue shaped like the real one: canonical core verbs first, then hidden tools. */
function buildSyntheticCatalog(size: number, seed: number): McpTool[] {
  const next = mulberry32(seed);
  const tools: McpTool[] = [];
  const coreVerbs = [...MCP_CORE_TOOL_SUFFIXES];
  for (let index = 0; index < size; index += 1) {
    const suffix =
      index < coreVerbs.length
        ? coreVerbs[index]
        : `${CATALOG_WORDS[Math.floor(next() * CATALOG_WORDS.length)]}_${CATALOG_WORDS[Math.floor(next() * CATALOG_WORDS.length)]}_${index}`;
    const sentence = DESCRIPTION_SENTENCES[Math.floor(next() * DESCRIPTION_SENTENCES.length)];
    const topic = CATALOG_WORDS[Math.floor(next() * CATALOG_WORDS.length)];
    tools.push({
      name: `${CANONICAL_PREFIX}${suffix}`,
      description: `${sentence} Tool ${index} handles ${topic} operations.`,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    });
  }
  return tools;
}

/**
 * Pre-index baseline: the `discoverMcpTools` body before the TF-IDF index —
 * capability filter (run twice: once for callable tools, once inside
 * `advertisedMcpTools`), then per-tool lowercase substring scan.
 */
function legacyDiscoverMcpTools(
  tools: readonly McpTool[],
  caps: TokenCapabilities | null | undefined,
  migratedOperations: Readonly<Record<string, string>>,
  profile: McpToolProfile,
  query: string
): string[] {
  const callable = capabilityFilteredMcpTools(tools, caps, migratedOperations);
  const advertised = advertisedMcpTools(tools, caps, migratedOperations, profile);
  const advertisedSuffixes = new Set<string>();
  for (const tool of advertised) {
    const suffix = toolNameSuffix(tool.name);
    if (suffix !== null) advertisedSuffixes.add(suffix);
  }
  const queryLower = query.trim().toLowerCase();
  const seen = new Set<string>();
  const hits: string[] = [];
  for (const tool of callable) {
    if (!tool.name.startsWith(CANONICAL_PREFIX)) continue;
    const suffix = tool.name.slice(CANONICAL_PREFIX.length);
    if (advertisedSuffixes.has(suffix) || seen.has(suffix)) continue;
    if (
      queryLower.length > 0 &&
      !tool.name.toLowerCase().includes(queryLower) &&
      !tool.description.toLowerCase().includes(queryLower)
    ) {
      continue;
    }
    seen.add(suffix);
    hits.push(tool.name);
  }
  hits.sort((a, b) => a.localeCompare(b));
  return hits;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)));
  return sorted[index] ?? 0;
}

function summarize(samples: readonly number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  let total = 0;
  for (const value of sorted) total += value;
  return {
    iterations: sorted.length,
    meanMs: sorted.length === 0 ? 0 : total / sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted.length === 0 ? 0 : sorted[sorted.length - 1],
  };
}

/**
 * Run the benchmark. Each iteration runs one query against the indexed
 * `discoverMcpTools` path and the legacy substring scan, interleaved so
 * machine noise hits both sides equally.
 */
export function runMcpToolSearchBench(
  options: { catalogSize?: number; iterations?: number; warmup?: number; seed?: number } = {}
): McpToolSearchBenchResult {
  const catalogSize = options.catalogSize ?? 110;
  const iterations = options.iterations ?? 200;
  const warmup = options.warmup ?? 20;
  const seed = options.seed ?? 0x5eed;

  const tools = buildSyntheticCatalog(catalogSize, seed);
  const queries = ["memory", "graph", "transcript", "session", "console_state", "nonexistent-verb"];

  const indexBuildStartedAt = performance.now();
  getMcpToolSearchIndex(tools);
  const indexBuildMs = performance.now() - indexBuildStartedAt;

  const indexedSamples: number[] = [];
  const legacySamples: number[] = [];
  for (let index = 0; index < warmup * queries.length; index += 1) {
    const query = queries[index % queries.length];
    discoverMcpTools(tools, undefined, EMPTY_MIGRATED, "core", query);
    legacyDiscoverMcpTools(tools, undefined, EMPTY_MIGRATED, "core", query);
  }
  for (let index = 0; index < iterations; index += 1) {
    const query = queries[index % queries.length];

    const indexedStartedAt = performance.now();
    discoverMcpTools(tools, undefined, EMPTY_MIGRATED, "core", query);
    indexedSamples.push(performance.now() - indexedStartedAt);

    const legacyStartedAt = performance.now();
    legacyDiscoverMcpTools(tools, undefined, EMPTY_MIGRATED, "core", query);
    legacySamples.push(performance.now() - legacyStartedAt);
  }

  const indexed = summarize(indexedSamples);
  const legacySubstringScan = summarize(legacySamples);
  return {
    catalogSize,
    queries,
    iterations,
    indexBuildMs,
    indexed,
    legacySubstringScan,
    speedup: indexed.meanMs === 0 ? 0 : legacySubstringScan.meanMs / indexed.meanMs,
    budgetMs: MCP_TOOL_LOOKUP_BUDGET_MS,
    withinBudget: indexed.p50Ms < MCP_TOOL_LOOKUP_BUDGET_MS,
  };
}

/** CLI entry point: print the JSON report and exit non-zero when over budget. */
export function runMcpToolSearchBenchCli(): void {
  const result = runMcpToolSearchBench();
  console.log(JSON.stringify(result, null, 2));
  if (!result.withinBudget) {
    console.error(
      `mcp-tool-search bench: median ${result.indexed.p50Ms.toFixed(2)}ms exceeds the ${result.budgetMs}ms lookup budget`
    );
    process.exit(1);
  }
}

if (process.argv[1]) {
  try {
    const { pathToFileURL } = await import("node:url");
    if (import.meta.url === pathToFileURL(process.argv[1]).href) {
      runMcpToolSearchBenchCli();
    }
  } catch {
    if (import.meta.url === `file://${process.argv[1]}`) {
      runMcpToolSearchBenchCli();
    }
  }
}
