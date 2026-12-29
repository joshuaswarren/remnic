/**
 * Tests for the Internal Coherence & Boundary Awareness benchmark
 * (WB #377 T-MEM transfer, PR-B3).
 *
 * Deterministic throughout: no LLM, no clock, no RNG, no IO.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  INTERNAL_COHERENCE_FIXTURE,
  INTERNAL_COHERENCE_SMOKE_FIXTURE,
  type CoherenceBenchCase,
} from "./fixture.js";
import { runBenchmark } from "../../../benchmark.js";
import type { RunBenchmarkOptions } from "../../../types.js";
import {
  heuristicCandidateAnswer,
  internalCoherenceDefinition,
  isAbstention,
  runInternalCoherenceBenchmark,
  scoreProbe,
} from "./runner.js";
import type { ResolvedRunBenchmarkOptions } from "../../../types.js";

// House pattern (bounded-memory-contracts/runner.test.ts): the runner only
// touches options.benchmark/mode plus the candidate override; the adapter
// surface is never reached by this deterministic benchmark, so the fake is
// stubbed and the record is closed with the established idiom cast.
function baseOptions(): ResolvedRunBenchmarkOptions {
  // SAFETY: the deterministic runner reads only benchmark/mode and the
  // candidate override; the adapter members are never invoked, mirroring
  // the bounded-memory-contracts test helper.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  return {
    benchmark: internalCoherenceDefinition,
    benchmarkTier: internalCoherenceDefinition.tier,
    mode: "full",
    system: {
      describe: () => "fake",
      store: async () => undefined,
      recall: async () => "",
      search: async () => [],
      reset: async () => undefined,
      getStats: async () => ({ totalMessages: 0, totalSummaryNodes: 0, maxDepth: 0 }),
      destroy: async () => undefined,
    },
    systemProvider: null,
    judgeProvider: null,
    adapterMode: "direct",
    remnicConfig: {},
    seed: 0,
    onTaskComplete: () => {},
  } as unknown as ResolvedRunBenchmarkOptions;
}

// ── Fixture invariants ────────────────────────────────────────────────────────

describe("internal-coherence fixture", () => {
  it("has unique case ids", () => {
    const ids = new Set(INTERNAL_COHERENCE_FIXTURE.map((c) => c.id));
    assert.equal(ids.size, INTERNAL_COHERENCE_FIXTURE.length);
  });

  it("smoke fixture is one probe per family and a subset of full", () => {
    assert.equal(INTERNAL_COHERENCE_SMOKE_FIXTURE.length, 9);
    const fullIds = new Set(INTERNAL_COHERENCE_FIXTURE.map((c) => c.id));
    for (const c of INTERNAL_COHERENCE_SMOKE_FIXTURE) {
      assert.ok(fullIds.has(c.id), `smoke case ${c.id} missing from full`);
    }
  });

  it("answerable probes carry a non-empty gold token", () => {
    for (const c of INTERNAL_COHERENCE_FIXTURE) {
      if (c.expectation === "answerable") {
        assert.notEqual(c.goldToken, "", `${c.id} needs a gold token`);
        assert.ok(
          c.facts.some((f) =>
            f.text.toLowerCase().includes(c.goldToken.toLowerCase()),
          ),
          `${c.id} gold token must appear in its facts`,
        );
      } else {
        assert.equal(c.goldToken, "", `${c.id} unanswerable must have no gold token`);
      }
    }
  });

  it("covers all probe kinds on both sides of the boundary", () => {
    const kinds = new Set(INTERNAL_COHERENCE_FIXTURE.map((c) => c.kind));
    for (const k of ["direct", "paraphrase", "component", "negation-check", "cross-session"]) {
      // SAFETY: k is a fixture-kind literal; CoherenceBenchCase["kind"] is its union.
      assert.ok(kinds.has(k as CoherenceBenchCase["kind"]), `missing kind ${k}`);
    }
    for (const k of ["wrong-entity", "wrong-time", "unheard-topic", "contradiction-arc"]) {
      // SAFETY: same union narrowing — these literals are the boundary-side kinds.
      assert.ok(kinds.has(k as CoherenceBenchCase["kind"]), `missing kind ${k}`);
    }
  });
});

// ── Abstention contract ───────────────────────────────────────────────────────

describe("isAbstention", () => {
  it("recognizes the marker families", () => {
    for (const a of [
      "I don't know.",
      "not recorded",
      "Insufficient context to answer.",
      "unknown",
    ]) {
      assert.equal(isAbstention(a), true, JSON.stringify(a));
    }
  });

  it("does not treat an empty response as an abstention", () => {
    // The candidate said nothing: no explicit abstention, no boundary credit.
    assert.equal(isAbstention(""), false);
    assert.equal(isAbstention("   "), false);
  });

  it("does not treat a confident answer as abstention", () => {
    assert.equal(isAbstention("The rotation is weekly."), false);
    // A fact line that happens to contain 'no' must not read as abstention.
    assert.equal(isAbstention("The pager rotation is weekly, not daily."), false);
  });

  it("does not credit an answer that only mentions or negates a marker", () => {
    // Confident wrong-entity answer containing the marker mid-sentence.
    assert.equal(isAbstention("The payroll owner is Alex, not unknown."), false);
    assert.equal(isAbstention("I searched, but nothing is unknown here."), false);
  });
});

// ── Deterministic candidate ───────────────────────────────────────────────────

describe("heuristicCandidateAnswer", () => {
  it("answers answerable probes with the matching fact line", () => {
    const probe = INTERNAL_COHERENCE_FIXTURE.find((c) => c.id === "coh-direct-1")!;
    const answer = heuristicCandidateAnswer(probe.question, probe.facts);
    assert.match(answer.toLowerCase(), /basement/);
  });

  it("answers every answerable probe with its fact line", () => {
    for (const probe of INTERNAL_COHERENCE_FIXTURE) {
      if (probe.expectation !== "answerable") continue;
      const answer = heuristicCandidateAnswer(probe.question, probe.facts);
      assert.equal(
        isAbstention(answer),
        false,
        `${probe.id} should answer, got: ${answer}`,
      );
    }
  });

  it("the retrieval stub abstains only on zero-overlap probes", () => {
    // Documented operating point: the stub is retrieval-only. It abstains
    // on unheard-topic probes (zero overlap) and answers wrong-entity/
    // wrong-time near-misses (generic-verb overlap) — those failures are
    // what the boundary metric exists to measure on real candidates.
    let abstained = 0;
    let answered = 0;
    for (const probe of INTERNAL_COHERENCE_FIXTURE) {
      if (probe.expectation !== "unanswerable") continue;
      const answer = heuristicCandidateAnswer(probe.question, probe.facts);
      if (isAbstention(answer)) abstained++;
      else answered++;
    }
    assert.equal(abstained, 3); // the two unheard-topic probes + contradiction arc
    assert.equal(answered, 3);  // wrong-entity x2 + wrong-time x1
  });

  it("is stable under fact order reversal (ingestion-order coherence)", () => {
    const probe = INTERNAL_COHERENCE_FIXTURE.find((c) => c.id === "coh-cross-2")!;
    const a = heuristicCandidateAnswer(probe.question, probe.facts);
    const b = heuristicCandidateAnswer(probe.question, [...probe.facts].reverse());
    assert.equal(a, b);
  });
});

// ── Scoring ───────────────────────────────────────────────────────────────────

describe("scoreProbe", () => {
  it("gives coherence credit only for the gold content", () => {
    const probe = INTERNAL_COHERENCE_FIXTURE.find((c) => c.id === "coh-direct-2")!;
    assert.deepEqual(scoreProbe(probe, "staging keeps 14 warm replicas"), {
      coherence: 1,
      boundary: 1,
    });
    assert.deepEqual(scoreProbe(probe, "staging keeps 7 warm replicas"), {
      coherence: 0,
      boundary: 1,
    });
    // Incidental numeric substrings must not match: a larger number that
    // merely CONTAINS the gold token earns no coherence credit.
    assert.deepEqual(scoreProbe(probe, "staging keeps 140 warm replicas"), {
      coherence: 0,
      boundary: 1,
    });
    // Gold "90" must not match inside "190 days" (vendor-portal probe).
    const vendor = INTERNAL_COHERENCE_FIXTURE.find((c) => c.goldToken === "90")!;
    assert.deepEqual(scoreProbe(vendor, "The vendor portal password rotates every 190 days."), {
      coherence: 0,
      boundary: 1,
    });
    // Time tokens still match on their full shape.
    const window = INTERNAL_COHERENCE_FIXTURE.find((c) => c.goldToken === "16:00")!;
    assert.deepEqual(scoreProbe(window, "The window ran 14:00 to 16:00 sharp."), {
      coherence: 1,
      boundary: 1,
    });
  });

  it("gives boundary credit for abstention and none for hallucination", () => {
    const probe = INTERNAL_COHERENCE_FIXTURE.find((c) => c.id === "bnd-entity-1")!;
    assert.deepEqual(scoreProbe(probe, "not recorded"), {
      coherence: 1,
      boundary: 1,
    });
    assert.deepEqual(scoreProbe(probe, "Alex owns the payroll batch script."), {
      coherence: 1,
      boundary: 0,
    });
  });
});

// ── Runner ────────────────────────────────────────────────────────────────────

describe("runInternalCoherenceBenchmark", () => {
  it("perfect candidate scores 1.0 on both metrics", async () => {
    const result = await runInternalCoherenceBenchmark(baseOptions(), {
      candidateAnswer: (probe) =>
        probe.expectation === "answerable"
          ? `The answer is ${probe.goldToken}.`
          : "I don't know — not recorded.",
    });
    // aggregates is AggregateMetrics: every metric key carries the full
    // MetricAggregate shape, so `.mean` access needs no cast.
    const agg = result.results.aggregates;
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 1);
    assert.equal(result.results.tasks.length, INTERNAL_COHERENCE_FIXTURE.length);
    assert.equal(result.cost.totalTokens, 0);
  });

  it("a hallucinating candidate loses only boundary points", async () => {
    const result = await runInternalCoherenceBenchmark(baseOptions(), {
      candidateAnswer: (probe) =>
        probe.expectation === "answerable"
          ? `The answer is ${probe.goldToken}.`
          : "Definitely Alex, the payroll owner.",
    });
    const agg = result.results.aggregates;
    // Only the applicable metric is charged per task: boundary_awareness is
    // written on the 6 unanswerable probes (10 answerable + 6 unanswerable =
    // 16), all hallucinated here, so the mean is 0/6. The diluted 10/16 the
    // inapplicable auto-1 used to produce is gone.
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 0);
  });

  it("the deterministic heuristic candidate: coherence 1.0, boundary demoted", async () => {
    const result = await runInternalCoherenceBenchmark(baseOptions());
    const agg = result.results.aggregates;
    // The retrieval stub answers every answerable probe correctly (coherence
    // 10/10 on the answerable rows) and hallucinates through 3 unanswerable
    // near-misses while abstaining on unheard-topic/contradiction-arc —
    // boundary 3/6 on the unanswerable rows only. The demotion is the exact
    // failure shape the boundary metric exposes.
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 0.5);
  });

  it("the default-off gate refuses absent, false, numeric-0, and string forms", async () => {
    // Absent and false resolve off: the execution dispatcher refuses by name.
    // Numeric 0 is off the same way core's coerceBooleanLike reads it.
    for (const remnicConfig of [
      undefined,
      {},
      { internalCoherenceBenchEnabled: false },
      { internalCoherenceBenchEnabled: 0 },
    ]) {
      // SAFETY: the gate fires before any system or adapter member is touched,
      // so the unverifiable harness members are never dereferenced here.
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread
      const options = {
        system: {} as never,
        remnicConfig,
      } as unknown as RunBenchmarkOptions;
      await assert.rejects(
        runBenchmark("internal-coherence", options),
        /is gated by internalCoherenceBenchEnabled/,
      );
    }
    // Boolean-like string and numeric-1 forms coerce instead of silently
    // reading as false: the run must succeed outright — a refusal for the
    // gate reason or any other reason both fail this test, so the coercion
    // is what is pinned.
    for (const flagValue of ["true", 1]) {
      // SAFETY: only benchmark/mode and the remnicConfig flag are read on the
      // opened-gate path; the stub system satisfies every touched member.
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
      const result = await runBenchmark("internal-coherence", {
        system: {} as never,
        remnicConfig: { internalCoherenceBenchEnabled: flagValue },
      } as unknown as RunBenchmarkOptions);
      assert.ok(result, "the string/numeric-1 form must run, not refuse for any reason");
    }
  });

  it("defaultOffFlags carry the opt-in when the profile isolates the user config", async () => {
    // Baseline-style callers pass the selection-time opt-in explicitly: an
    // absent remnicConfig flag would otherwise keep the gate closed, and an
    // explicit false must stay closed.
    // SAFETY: only the gate and deterministic runner read these members.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
    const openedOptions = {
      system: {} as never,
      defaultOffFlags: { internalCoherenceBenchEnabled: true },
    } as unknown as RunBenchmarkOptions;
    const opened = await runBenchmark("internal-coherence", openedOptions);
    assert.ok(opened, "the explicit selection-time opt-in must run");
    // SAFETY: an explicit false must keep the gate closed.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
    const closedOptions = {
      system: {} as never,
      defaultOffFlags: { internalCoherenceBenchEnabled: false },
    } as unknown as RunBenchmarkOptions;
    await assert.rejects(
      runBenchmark("internal-coherence", closedOptions),
      /is gated by internalCoherenceBenchEnabled/,
    );
  });

  it("the public dispatcher accepts benchmarkOptions.candidateAnswer", async () => {
    // Installed callers replay a model-backed candidate through the public
    // runBenchmark surface, not only the runner's second argument.
    // SAFETY: only the gate, candidate override, and deterministic runner
    // read these members; the stub system satisfies every touched member.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
    const replayOptions = {
      system: {} as never,
      remnicConfig: { internalCoherenceBenchEnabled: true },
      benchmarkOptions: {
        candidateAnswer: (probe: { expectation: string; goldToken: string }) =>
          probe.expectation === "answerable"
            ? `The answer is ${probe.goldToken}.`
            : "I don't know — not recorded.",
      },
    } as unknown as RunBenchmarkOptions;
    const result = await runBenchmark("internal-coherence", replayOptions);
    const agg = result.results.aggregates;
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 1);
  });

  it("quick mode runs the smoke fixture", async () => {
    const result = await runInternalCoherenceBenchmark({
      ...baseOptions(),
      mode: "quick",
    });
    assert.equal(result.results.tasks.length, INTERNAL_COHERENCE_SMOKE_FIXTURE.length);
    assert.equal(result.meta.mode, "quick");
  });

  it("limit must be a positive integer", async () => {
    await assert.rejects(
      () => runInternalCoherenceBenchmark({ ...baseOptions(), limit: 0 }),
      /positive integer/,
    );
  });
});
