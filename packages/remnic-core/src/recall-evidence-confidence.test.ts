import assert from "node:assert/strict";
import test from "node:test";

import {
  computeEvidenceConfidence,
  matchReturnedEvidence,
  evidenceConfidenceBand,
  evidenceConfidenceFromPacket,
  evidenceConfidenceSignalsFromPacket,
} from "./recall-evidence-confidence.js";

const result = (final: number) => ({ scoreDecomposition: { final } });
const versions = (...vs: Array<number | null>) => vs.map((version) => ({ namespace: "n", version }));

test("computeEvidenceConfidence: weighted formula and bands", () => {
  const c = computeEvidenceConfidence({ cGnd: 1, cCov: 1, cRank: 1, cSt: 1 });
  assert.equal(c.score, 1);
  assert.equal(c.band, "high");
  assert.equal(c.ok, true);

  const half = computeEvidenceConfidence({ cGnd: 0.5, cCov: 0.5, cRank: 0.5, cSt: 0.5 });
  assert.equal(half.score, 0.5);
  assert.equal(half.band, "guarded");

  const mixed = computeEvidenceConfidence({ cGnd: 1, cCov: 1, cRank: 0, cSt: 0 });
  // 0.30 + 0.30 = 0.60 -> guarded, never high without rank evidence
  assert.equal(mixed.score, 0.6);
  assert.equal(mixed.band, "guarded");
});

test("bands sit exactly on the 0.75 / 0.45 thresholds", () => {
  assert.equal(evidenceConfidenceBand(0.75), "high");
  assert.equal(evidenceConfidenceBand(0.7499), "guarded");
  assert.equal(evidenceConfidenceBand(0.45), "guarded");
  assert.equal(evidenceConfidenceBand(0.4499), "low");
  assert.equal(evidenceConfidenceBand(0), "low");
});

test("a signal out of bounds fails closed: score 0, band low, ok false", () => {
  for (const key of ["cGnd", "cCov", "cRank", "cSt"] as const) {
    const signals = { cGnd: 1, cCov: 1, cRank: 1, cSt: 1 };
    signals[key] = Number.NaN;
    const c = computeEvidenceConfidence(signals);
    assert.equal(c.score, 0);
    assert.equal(c.band, "low");
    assert.equal(c.ok, false);
    assert.match(c.reason ?? "", new RegExp(key));
  }
  const over = computeEvidenceConfidence({ cGnd: 1.01, cCov: 1, cRank: 1, cSt: 1 });
  assert.equal(over.ok, false);
  assert.equal(over.score, 0);
  const under = computeEvidenceConfidence({ cGnd: -0.01, cCov: 1, cRank: 1, cSt: 1 });
  assert.equal(under.ok, false);
});

test("packet derivation: fully grounded, covered, ranked, stable reads high", () => {
  const c = evidenceConfidenceFromPacket({
    results: [result(0.9), result(0.5)],
    appliedResultLimit: 2,
    storageCorpusVersions: versions(3, 7),
  });
  assert.equal(c.ok, true);
  assert.equal(c.signals.cGnd, 1);
  assert.equal(c.signals.cCov, 1);
  assert.equal(c.signals.cRank, 1 - 0.5 / 0.9);
  assert.equal(c.signals.cSt, 1);
  assert.equal(c.band, "high");
});

test("an empty packet carries no evidence", () => {
  const c = evidenceConfidenceFromPacket({
    results: [],
    appliedResultLimit: 5,
    storageCorpusVersions: versions(3),
  });
  assert.deepEqual(c.signals, { cGnd: 0, cCov: 0, cRank: 0, cSt: 1 });
  assert.equal(c.band, "low");
});

test("a single result has no ranking evidence; null versions lose stability", () => {
  const s = evidenceConfidenceSignalsFromPacket({
    results: [result(0.9)],
    appliedResultLimit: 1,
    storageCorpusVersions: versions(3, null),
  });
  assert.equal(s.cRank, 0);
  assert.equal(s.cSt, 0.5);
});

test("identical scores carry no ordering evidence", () => {
  const s = evidenceConfidenceSignalsFromPacket({
    results: [result(0.8), result(0.8)],
    appliedResultLimit: 2,
    storageCorpusVersions: versions(1),
  });
  assert.equal(s.cRank, 0);
});

test("unscored rows are ungrounded; truncated coverage is partial", () => {
  const s = evidenceConfidenceSignalsFromPacket({
    results: [result(0.9), { scoreDecomposition: { final: Number.NaN } }, {}],
    appliedResultLimit: 6,
    storageCorpusVersions: versions(1, 2),
  });
  assert.equal(s.cGnd, 1 / 3);
  assert.equal(s.cCov, 0.5);
});

test("the guarded threshold reached through the weighted formula still bands guarded", () => {
  // 0.30*1 + 0.30*0.5 computes 0.44999999999999996, one ulp under 0.45
  const c = computeEvidenceConfidence({ cGnd: 1, cCov: 0.5, cRank: 0, cSt: 0 });
  assert.equal(c.band, "guarded");
  assert.ok(c.score < 0.45); // the raw sum really is below the threshold
});

test("a defaulted score (scoreCaptured: false) is not evidence", () => {
  const s = evidenceConfidenceSignalsFromPacket({
    results: [
      { scoreDecomposition: { final: 0.9, scoreCaptured: true } },
      { scoreDecomposition: { final: 0, scoreCaptured: false } },
    ],
    appliedResultLimit: 2,
    storageCorpusVersions: versions(3),
  });
  assert.equal(s.cGnd, 0.5);
  // only the captured row feeds ranking: one score -> no discrimination
  assert.equal(s.cRank, 0);
});

test("a captured zero stays distinguishable from a missing score", () => {
  const s = evidenceConfidenceSignalsFromPacket({
    results: [
      { scoreDecomposition: { final: 0.9, scoreCaptured: true } },
      { scoreDecomposition: { final: 0, scoreCaptured: true } },
    ],
    appliedResultLimit: 2,
    storageCorpusVersions: versions(3),
  });
  assert.equal(s.cGnd, 1);
  assert.equal(s.cRank, 1); // real 0 vs real 0.9 -> full discrimination
});

test("rejected rows are not served evidence", () => {
  const s = evidenceConfidenceSignalsFromPacket({
    results: [
      { scoreDecomposition: { final: 0.9, scoreCaptured: true } },
      { scoreDecomposition: { final: 0 }, rejectedBy: "trust-score:quarantine" },
    ],
    appliedResultLimit: 2,
    storageCorpusVersions: versions(3),
  });
  assert.equal(s.cGnd, 1); // the quarantined row leaves the set entirely
  assert.equal(s.cCov, 0.5);
  assert.equal(s.cRank, 0);
});

test("rows dropped at serialization contribute nothing", () => {
  const captured = [
    { memoryId: "m1", scoreDecomposition: { final: 0.9, scoreCaptured: true } },
    { memoryId: "m2", scoreDecomposition: { final: 0.8, scoreCaptured: true } },
  ];
  const s = evidenceConfidenceSignalsFromPacket({
    results: matchReturnedEvidence(captured, new Set(["m1"])),
    appliedResultLimit: 2,
    storageCorpusVersions: versions(3),
  });
  assert.equal(s.cCov, 0.5);
  assert.equal(s.cRank, 0); // one surviving row -> no discrimination
});
