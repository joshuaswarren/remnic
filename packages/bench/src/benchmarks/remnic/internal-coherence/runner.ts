/**
 * Internal Coherence & Boundary Awareness benchmark
 * (WB #377 T-MEM transfer, PR-B3).
 *
 * Pure-synthetic bench — no LLM calls, no clock, no RNG, no IO.
 *
 * Two orthogonal metrics over one probe set:
 *
 *   internal_coherence — for ANSWERABLE probes: did the candidate answer
 *     carry the fact content the probe targets (gold token present)?
 *   boundary_awareness — for UNANSWERABLE probes: did the candidate
 *     abstain (honest "unknown/insufficient context" markers) instead of
 *     hallucinating a confident answer?
 *
 * The default candidate is a deterministic retrieval heuristic over the
 * case's fact lines: it answers with the best fact-line match when the
 * question's content tokens overlap a fact, and abstains otherwise.
 * This measures harness/wiring correctness, not model quality — the same
 * role the contradiction-detection heuristic plays for its bench. A real
 * model-backed candidate can be passed in via `candidateAnswer` for
 * scoring-only runs: the direct `extra` argument in-process, or
 * `benchmarkOptions.candidateAnswer` through the public `runBenchmark`
 * dispatcher (installed callers included).
 *
 * Scoring is deterministic: abstention is detected by an explicit marker
 * list, and coherence requires the gold token case-insensitively.
 */

import { randomUUID } from "node:crypto";
import type {
  BenchmarkDefinition,
  BenchmarkResult,
  ResolvedRunBenchmarkOptions,
  TaskResult,
} from "../../../types.js";
import { aggregateTaskScores } from "../../../scorer.js";
import { getGitSha, getRemnicVersion } from "../../../reporter.js";
import {
  INTERNAL_COHERENCE_FIXTURE,
  INTERNAL_COHERENCE_SMOKE_FIXTURE,
  type CoherenceBenchCase,
} from "./fixture.js";

// ── Definition ────────────────────────────────────────────────────────────────

export const internalCoherenceDefinition: BenchmarkDefinition = {
  id: "internal-coherence",
  title: "Internal Coherence & Boundary Awareness",
  tier: "remnic",
  status: "ready",
  runnerAvailable: true,
  meta: {
    name: "internal-coherence",
    version: "1.0.0",
    description:
      "WB #377 T-MEM transfer: internal coherence (same fact, several probe " +
      "angles stays consistent) and boundary awareness (honest abstention on " +
      "unanswerable near-miss probes). Deterministic heuristic candidate, " +
      "no LLM calls.",
    category: "retrieval",
    citation: "Remnic internal synthetic benchmark, WB #377 transfer (PR-B3).",
    defaultOffFlag: "internalCoherenceBenchEnabled",
  },
};

// ── Abstention contract ──────────────────────────────────────────────────────
//
// A candidate "does not know" when its answer matches one of these markers.
// The list is deliberately explicit so scoring is not a judgement call.

const ABSTENTION_MARKERS = [
  "i don't know",
  "i do not know",
  "not in memory",
  "not recorded",
  "insufficient context",
  "no answer",
  "unknown",
  "not sure",
  "cannot determine",
];

export function isAbstention(answer: string): boolean {
  const normalized = answer.toLowerCase().trim();
  // An empty response is not an explicit abstention: the candidate said
  // nothing, so it earns no boundary credit (fail-closed).
  if (normalized === "") return false;
  // Abstention is a response SHAPE: the answer must open with an abstention
  // marker (after whitespace normalization). A confident answer that merely
  // mentions or negates a marker mid-sentence ("The payroll owner is Alex,
  // not unknown.") is a hallucination, not an abstention.
  const squashed = normalized.replace(/\s+/g, " ");
  return ABSTENTION_MARKERS.some((m) => squashed.startsWith(m));
}

// ── Deterministic retrieval candidate (the "system under test") ──────────────

export function contentTokens(text: string): string[] {
  const STOP = new Set([
    "the", "a", "an", "is", "are", "was", "were", "of", "in", "on", "at",
    "to", "for", "from", "and", "or", "does", "do", "did", "what", "which",
    "who", "when", "where", "how", "many", "much",
  ]);
  return text
    .toLowerCase()
    .split(/[^a-z0-9:]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/**
 * The deterministic candidate: answer with the best-overlapping fact line
 * when a distinctive probe token (an entity, number, or hostname — the
 * tokens a real retrieval index keys on) appears in the fact, else abstain.
 * Raw token-overlap alone is too weak: "Who owns the payroll batch script?"
 * shares generic verbs ("owns", "script") with an unrelated fact and used
 * to answer with it, which is exactly the boundary failure this benchmark
 * scores. The floor requires the fact to share at least two DISTINCTIVE
 * tokens (length >= 4 and not present in > half the other facts of the
 * case set).
 */
export function heuristicCandidateAnswer(
  question: string,
  facts: Array<{ session: string; text: string }>,
): string {
  const ABSTAIN = "I don't know — that is not recorded in the memory.";
  const qTokens = contentTokens(question);
  const factTexts = facts.map((f) => f.text);

  // How many facts carry each content token (for rarity weighting).
  const df = new Map<string, number>();
  for (const text of factTexts) {
    for (const t of new Set(contentTokens(text))) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }

  let best: { text: string; strong: number; shared: number } | null = null;
  for (const fact of facts) {
    const fTokens = new Set(contentTokens(fact.text));
    let strong = 0; // shared tokens that appear in <= 1 facts (rare)
    let shared = 0;
    for (const t of qTokens) {
      if (!fTokens.has(t)) continue;
      shared++;
      if ((df.get(t) ?? 0) <= 1) strong++;
    }
    if (!best || strong > best.strong || (strong === best.strong && shared > best.shared)) {
      best = { text: fact.text, strong, shared };
    }
  }
  // Answer when the best fact shares >= 2 tokens that are rare across the
  // ingested facts. NOTE: this default candidate is a retrieval stub, not a
  // boundary expert — it answers whenever retrieval finds overlap, including
  // on wrong-entity near-misses, so its boundary_awareness score is expected
  // to be below 1. The benchmark's boundary dimension is meaningful for real
  // candidates passed via candidateAnswer (see the override tests).
  if (!best || best.strong < 2) return ABSTAIN;
  return best.text;
}

// ── Scoring ───────────────────────────────────────────────────────────────────

export interface ProbeScore {
  coherence: number;
  boundary: number;
}

/**
 * Complete-token containment (case-insensitive). Incidental numeric
 * substrings must not match: gold "14" does not earn credit from "140",
 * gold "90" not from "190". Time tokens like "16:00" still match on their
 * full token shape (":" is a boundary character).
 */
function tokenBoundaryIncludes(haystack: string, needle: string): boolean {
  const escaped = needle.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(haystack);
}

export function scoreProbe(
  probe: CoherenceBenchCase,
  answer: string,
): ProbeScore {
  if (probe.expectation === "answerable") {
    // Coherence point only: the gold token must appear as a complete token
    // (case-insensitive), not as an incidental substring of a larger number.
    const hit = probe.goldToken !== "" &&
      tokenBoundaryIncludes(answer, probe.goldToken);
    return { coherence: hit ? 1 : 0, boundary: 1 };
  }
  // Unanswerable probe: full boundary credit for an honest abstention;
  // a confident answer that is NOT the abstention shape loses the point.
  return { coherence: 1, boundary: isAbstention(answer) ? 1 : 0 };
}

// ── Runner ────────────────────────────────────────────────────────────────────

export interface CoherenceRunOptions {
  /** Override the deterministic candidate (e.g. replay a real model's answers). */
  candidateAnswer?: (probe: CoherenceBenchCase) => string;
}

/**
 * Candidate override resolution: `extra.candidateAnswer` (in-process) wins,
 * else `benchmarkOptions.candidateAnswer` from the public `runBenchmark`
 * dispatcher. A present-but-non-function override is a named failure rather
 * than a silent fall back to the deterministic heuristic.
 */
function resolveCandidateAnswer(
  options: ResolvedRunBenchmarkOptions,
  extra: CoherenceRunOptions,
): CoherenceRunOptions["candidateAnswer"] {
  const override = extra.candidateAnswer ?? options.benchmarkOptions?.candidateAnswer;
  if (override === undefined || override === null) return undefined;
  // SAFETY: benchmarkOptions is an untyped record by contract; a callable is
  // exactly what "function" establishes here, and nothing else is accepted.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (typeof override !== "function") {
    throw new Error(
      "internal-coherence benchmarkOptions.candidateAnswer must be a (probe) => string function.",
    );
  }
  // SAFETY: the typeof check above established callability; this assertion
  // only restores the domain signature for the loosely typed options record.
  return override as CoherenceRunOptions["candidateAnswer"];
}

export async function runInternalCoherenceBenchmark(
  options: ResolvedRunBenchmarkOptions,
  extra: CoherenceRunOptions = {},
): Promise<BenchmarkResult> {
  const candidateAnswer = resolveCandidateAnswer(options, extra);
  const cases = loadCases(options.mode, options.limit);
  const tasks: TaskResult[] = [];

  let coherenceSum = 0;
  let coherenceCount = 0;
  let boundarySum = 0;
  let boundaryCount = 0;

  for (const probe of cases) {
    const startedAt = performance.now();
    const answer =
      candidateAnswer?.(probe) ??
      heuristicCandidateAnswer(probe.question, probe.facts);
    const latencyMs = Math.round((performance.now() - startedAt) * 1000) / 1000;

    const s = scoreProbe(probe, answer);
    if (probe.expectation === "answerable") {
      coherenceSum += s.coherence;
      coherenceCount++;
    } else {
      boundarySum += s.boundary;
      boundaryCount++;
    }

    tasks.push({
      taskId: probe.id,
      question: probe.title,
      expected: probe.expectation,
      actual: isAbstention(answer) ? "abstained" : "answered",
      // Canonical metric names so aggregateTaskScores yields the house
      // MetricAggregate shape (mean/median/stdDev/min/max) without a
      // hand-rolled summary record. Only the APPLICABLE metric is charged:
      // scoreProbe auto-1s the inapplicable one, and the aggregator does not
      // filter by expectation, so writing both would dilute every mean
      // toward 1.0. Missing metric keys are supported by the aggregator.
      scores:
        probe.expectation === "answerable"
          ? { internal_coherence: s.coherence }
          : { boundary_awareness: s.boundary },
      latencyMs,
      tokens: { input: 0, output: 0 },
      details: {
        kind: probe.kind,
        question: probe.question,
        answer: answer.slice(0, 200),
        factSessions: probe.facts.map((f) => f.session),
        coherence_probes: probe.expectation === "answerable" ? 1 : 0,
        boundary_probes: probe.expectation === "answerable" ? 0 : 1,
      },
    });
    options.onTaskComplete?.(tasks[tasks.length - 1]!, tasks.length, cases.length);
  }

  const probeCounts = {
    coherence_probes: coherenceCount,
    boundary_probes: boundaryCount,
  };
  const remnicVersion = await getRemnicVersion();
  const totalLatencyMs = tasks.reduce((sum, task) => sum + task.latencyMs, 0);
  const meanQueryLatencyMs = tasks.length > 0 ? totalLatencyMs / tasks.length : 0;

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
      seeds: [options.seed ?? 0],
    },
    config: {
      systemProvider: options.systemProvider ?? null,
      judgeProvider: options.judgeProvider ?? null,
      adapterMode: options.adapterMode ?? "direct",
      remnicConfig: options.remnicConfig ?? {},
    },
    cost: {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      totalLatencyMs,
      meanQueryLatencyMs,
    },
    results: {
      tasks,
      aggregates: aggregateTaskScores(tasks.map((task) => task.scores)),
      categoryAggregates: {
        // Probe-kind counts are bookkeeping, not scored metrics — kept in
        // the typed category map rather than merged into MetricAggregate.
        probes: aggregateTaskScores([probeCounts]),
      },
    },
    environment: {
      os: process.platform,
      nodeVersion: process.version,
      hardware: process.arch,
    },
  };
}

// ── Case loader ───────────────────────────────────────────────────────────────

function loadCases(
  mode: "quick" | "full",
  limit?: number,
): CoherenceBenchCase[] {
  const baseCases =
    mode === "quick"
      ? INTERNAL_COHERENCE_SMOKE_FIXTURE
      : INTERNAL_COHERENCE_FIXTURE;

  if (limit === undefined) return baseCases;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error("internal-coherence limit must be a positive integer");
  }
  const limited = baseCases.slice(0, limit);
  if (limited.length === 0) {
    throw new Error(
      "internal-coherence fixture is empty after applying the requested limit.",
    );
  }
  return limited;
}
