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
import {
  heuristicCandidateAnswer,
  internalCoherenceDefinition,
  isAbstention,
  runInternalCoherenceBenchmark,
  scoreProbe,
} from "./runner.js";

const BASE_OPTIONS = {
  benchmark: internalCoherenceDefinition,
  benchmarkTier: internalCoherenceDefinition.tier,
  mode: "full" as const,
  systemProvider: null,
  judgeProvider: null,
  adapterMode: "direct" as const,
  remnicConfig: {},
  seed: 0,
  onTaskComplete: () => {},
};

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
      assert.ok(kinds.has(k as CoherenceBenchCase["kind"]), `missing kind ${k}`);
    }
    for (const k of ["wrong-entity", "wrong-time", "unheard-topic", "contradiction-arc"]) {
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
      "",
    ]) {
      assert.equal(isAbstention(a), true, JSON.stringify(a));
    }
  });

  it("does not treat a confident answer as abstention", () => {
    assert.equal(isAbstention("The rotation is weekly."), false);
    // A fact line that happens to contain 'no' must not read as abstention.
    assert.equal(isAbstention("The pager rotation is weekly, not daily."), false);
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
    const result = await runInternalCoherenceBenchmark(BASE_OPTIONS, {
      candidateAnswer: (probe) =>
        probe.expectation === "answerable"
          ? `The answer is ${probe.goldToken}.`
          : "I don't know — not recorded.",
    });
    const agg = result.results.aggregates as Record<string, { mean: number }>;
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 1);
    assert.equal(result.results.tasks.length, INTERNAL_COHERENCE_FIXTURE.length);
    assert.equal(result.cost.totalTokens, 0);
  });

  it("a hallucinating candidate loses only boundary points", async () => {
    const result = await runInternalCoherenceBenchmark(BASE_OPTIONS, {
      candidateAnswer: (probe) =>
        probe.expectation === "answerable"
          ? `The answer is ${probe.goldToken}.`
          : "Definitely Alex, the payroll owner.",
    });
    const agg = result.results.aggregates as Record<string, { mean: number }>;
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 0);
  });

  it("the deterministic heuristic candidate: coherence 1.0, boundary demoted", async () => {
    const result = await runInternalCoherenceBenchmark(BASE_OPTIONS);
    const agg = result.results.aggregates as Record<string, { mean: number }>;
    // The retrieval stub answers every answerable probe correctly and
    // hallucinates through the wrong-entity/wrong-time near-misses — the
    // exact failure shape the boundary metric is built to expose.
    assert.equal(agg.internal_coherence.mean, 1);
    assert.equal(agg.boundary_awareness.mean, 0.5);
  });

  it("quick mode runs the smoke fixture", async () => {
    const result = await runInternalCoherenceBenchmark({
      ...BASE_OPTIONS,
      mode: "quick" as const,
    });
    assert.equal(result.results.tasks.length, INTERNAL_COHERENCE_SMOKE_FIXTURE.length);
    assert.equal(result.meta.mode, "quick");
  });

  it("limit must be a positive integer", async () => {
    await assert.rejects(
      () => runInternalCoherenceBenchmark({ ...BASE_OPTIONS, limit: 0 }),
      /positive integer/,
    );
  });
});
