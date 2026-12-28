/**
 * Paired Forward-vs-Reversed NIAH probe (Workbook #239; Meta BCA
 * arXiv:2612.22625v1).
 *
 * Every case renders the same standing-memory haystack twice — once with
 * the target needle in key-before-value order, once value-before-key —
 * and asks the responder the same question. Per-orientation accuracy and
 * the discordant-pair split quantify the retrieval gain available from
 * putting entity keys before values in standing recall text.
 *
 * Requires a responder (`options.system.responder`); without one the run
 * is infrastructure-blocked. Hermetic otherwise: no store, no filesystem.
 */

import { randomUUID } from "node:crypto";

import type { BenchMemoryAdapter } from "../../../adapters/types.js";
import { BenchmarkRunBlockReason, BenchmarkRunBlockedError } from "../../../benchmark-run-blocked-error.js";
import { getGitSha, getRemnicVersion } from "../../../reporter.js";
import { aggregateTaskScores } from "../../../scorer.js";
import type {
  AggregateMetrics,
  BenchmarkDefinition,
  BenchmarkResult,
  ResolvedRunBenchmarkOptions,
  TaskResult,
} from "../../../types.js";
import { type NiahGridRow, buildNiahGrid, scoreNiahResponse, summarizeNiahPairs } from "./fixture.js";

export const niahPairedDefinition: BenchmarkDefinition = {
  id: "niah-paired",
  title: "Paired NIAH Value-Before-Key",
  tier: "remnic",
  status: "ready",
  runnerAvailable: true,
  meta: {
    name: "niah-paired",
    version: "1.0.0",
    description:
      "Paired forward-vs-reversed needle-in-haystack probe: identical standing-memory " +
      "documents differing only in the target needle's key/value clause order, " +
      "quantifying the value-before-key retrieval deficit (Workbook #239).",
    category: "retrieval",
    citation: "Meta BCA arXiv:2612.22625v1; Workbook #239",
  },
};

const QUICK_GRID = { cases: 4, fillers: 8, depths: [0.5] } as const;
const FULL_GRID = { cases: 12, fillers: 24, depths: [0.2, 0.5, 0.8] } as const;

function pointAggregate(value: number) {
  return { mean: value, median: value, stdDev: 0, min: value, max: value };
}

function selectGrid(mode: "quick" | "full", limit: number | undefined, seed: number): NiahGridRow[] {
  const grid = mode === "quick" ? QUICK_GRID : FULL_GRID;
  const rows = buildNiahGrid({ ...grid, seed });
  if (limit === undefined) return rows;
  if (!Number.isInteger(limit) || limit <= 0 || limit % 2 !== 0) {
    throw new Error("niah-paired limit must be a positive even integer");
  }
  if (limit > rows.length) {
    throw new Error(`niah-paired limit ${limit} exceeds grid size ${rows.length}`);
  }
  return rows.slice(0, limit);
}

export type NiahPairedRunOptions = Omit<ResolvedRunBenchmarkOptions, "system"> & {
  system?: Pick<BenchMemoryAdapter, "responder">;
};

export async function runNiahPairedBenchmark(options: NiahPairedRunOptions): Promise<BenchmarkResult> {
  const responder = options.system?.responder;
  if (responder === undefined) {
    throw new BenchmarkRunBlockedError(
      BenchmarkRunBlockReason.InfrastructureUnavailable,
      "niah-paired requires a responder (options.system.responder)"
    );
  }

  if (options.mode === "full" && options.iterations !== undefined && options.iterations !== 1) {
    throw new Error("niah-paired supports one iteration per full-mode run");
  }

  const seed = options.seed ?? 0;
  const rows = selectGrid(options.mode, options.limit, seed);
  const tasks: TaskResult[] = [];
  const scored: { caseId: string; ordering: NiahGridRow["ordering"]; correct: boolean }[] = [];
  let inputTokens = 0;
  let outputTokens = 0;

  for (const row of rows) {
    const start = performance.now();
    const response = await responder.respond(row.question, row.document, {});
    const latencyMs = performance.now() - start;
    inputTokens += response.tokens.input;
    outputTokens += response.tokens.output;
    const correct = scoreNiahResponse(response.text, row.value);
    scored.push({ caseId: row.caseId, ordering: row.ordering, correct });

    const scores = {
      correct: correct ? 1 : 0,
      ...(row.ordering === "forward"
        ? { forward_correct: correct ? 1 : 0 }
        : { reversed_correct: correct ? 1 : 0 }),
    };

    const task: TaskResult = {
      taskId: `${row.caseId}:${row.ordering}`,
      question: row.question,
      expected: row.value,
      actual: response.text,
      scores,
      latencyMs: Math.round(latencyMs * 100) / 100,
      tokens: { input: response.tokens.input, output: response.tokens.output },
      details: {
        caseId: row.caseId,
        ordering: row.ordering,
        depth: row.depth,
        fillerCount: row.fillerCount,
      },
    };
    tasks.push(task);
    options.onTaskComplete?.(task, tasks.length, rows.length);
  }

  const summary = summarizeNiahPairs(scored);
  const aggregated = aggregateTaskScores(tasks.map((task) => task.scores));
  const aggregates: AggregateMetrics = {
    ...aggregated,
    reversal_gap: pointAggregate(summary.reversalGap),
    pairs_both_correct: pointAggregate(summary.bothCorrect),
    pairs_forward_only: pointAggregate(summary.forwardOnly),
    pairs_reversed_only: pointAggregate(summary.reversedOnly),
    pairs_neither: pointAggregate(summary.neither),
    pairs_discordant: pointAggregate(summary.discordant),
  };

  const latencies = tasks.map((t) => t.latencyMs).sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0;
  const remnicVersion = await getRemnicVersion();
  const totalLatencyMs = tasks.reduce((sum, task) => sum + task.latencyMs, 0);

  return {
    meta: {
      id: randomUUID(),
      benchmark: options.benchmark.id,
      benchmarkTier: options.benchmark.tier,
      version: options.benchmark.meta.version,
      remnicVersion,
      gitSha: getGitSha(),
      timestamp: new Date().toISOString(),
      mode: options.mode,
      runCount: 1,
      seeds: [seed],
    },
    config: {
      systemProvider: options.systemProvider ?? null,
      judgeProvider: options.judgeProvider ?? null,
      adapterMode: options.adapterMode ?? "direct",
      remnicConfig: options.remnicConfig ?? {},
    },
    cost: {
      totalTokens: inputTokens + outputTokens,
      inputTokens,
      outputTokens,
      estimatedCostUsd: 0,
      totalLatencyMs,
      meanQueryLatencyMs: tasks.length > 0 ? totalLatencyMs / tasks.length : 0,
    },
    results: {
      tasks,
      aggregates: {
        ...aggregates,
        latency_p50_ms: pointAggregate(Math.round(p50 * 100) / 100),
        latency_p95_ms: pointAggregate(Math.round(p95 * 100) / 100),
      },
    },
    environment: {
      os: process.platform,
      nodeVersion: process.version,
      hardware: process.arch,
    },
  };
}
