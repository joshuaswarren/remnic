/**
 * Frozen-baseline CUSUM (Workbook #218).
 *
 * Covers the contract of the two-line core `s = max(0, s + e - eBar - k)`:
 *   1. At rest (`s === 0`) each sample retrains the baseline mean.
 *   2. While elevated (`s > 0`) the baseline FREEZES — a sustained drift
 *      regime cannot retrain `eBar` away and mask itself.
 *   3. `slack` absorbs per-run noise; the statistic only accumulates the
 *      excess above `eBar + slack`.
 *   4. `alarm` fires on `s > threshold`; `alarms` counts rising edges only.
 *   5. Once the regime returns to baseline the statistic decays by slack per
 *      run back to rest, and the baseline resumes retraining.
 *   6. Malformed persisted state is refused, never silently defaulted.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  driftCusumStep,
  driftCusumStateSchema,
  type DriftCusumState,
} from "./drift-cusum.js";

const K = 0.05;
const H = 0.3;

function runSeries(
  inputs: number[],
  slack = K,
  threshold = H,
): ReturnType<typeof driftCusumStep>[] {
  let state: DriftCusumState | null = null;
  return inputs.map((e) => {
    const step = driftCusumStep(state, e, slack, threshold);
    state = step.state;
    return step;
  });
}

test("the first sample trains the baseline instead of alarming", () => {
  const step = driftCusumStep(null, 0.5, K, H);
  assert.equal(step.state.count, 1);
  assert.equal(step.eBar, 0.5, "the sample IS the first baseline estimate");
  assert.equal(step.statistic, 0, "s = e - eBar - k = -k clamps to 0");
  assert.equal(step.alarm, false);
});

test("at rest the baseline tracks the running mean and s stays pinned", () => {
  const steps = runSeries([0.1, 0.1, 0.1]);
  assert.ok(Math.abs(steps[2]!.eBar - 0.1) < 1e-12);
  assert.equal(steps[2]!.state.count, 3);
  assert.equal(steps[2]!.statistic, 0, "a constant regime IS the baseline — no lift");
});

test("a jump above baseline accumulates the excess over slack and alarms", () => {
  const steps = runSeries([0, 0, 0.8]);
  assert.equal(steps[2]!.eBar, 0.8 / 3);
  const expected = 0.8 - steps[2]!.eBar - K;
  assert.ok(Math.abs(steps[2]!.statistic - expected) < 1e-12);
  assert.equal(steps[2]!.alarm, expected > H);
  assert.equal(steps[2]!.alarms, 1);
});

test("while elevated the baseline freezes — a regime cannot retrain itself away", () => {
  // Resting baseline 0.1; sustained drift at 0.5 lifts s. Once s > 0 the
  // next 0.5 sample must NOT fold into eBar — else eBar would chase the
  // drift regime and s could never outrun it.
  const steps = runSeries([0.1, 0.1, 0.5, 0.5, 0.5]);
  const lift = steps[2]!;
  assert.ok(lift.statistic > 0, "regime lift detected");
  const frozenBar = lift.eBar;
  const frozenCount = lift.state.count;
  for (const step of steps.slice(3)) {
    assert.equal(step.eBar, frozenBar, "eBar frozen while s > 0");
    assert.equal(step.state.count, frozenCount, "no new samples fold into the baseline");
  }
  // The last two samples each add e - eBar - k ≈ 0.35 — monotone accumulation.
  assert.ok(steps[4]!.statistic > steps[3]!.statistic);
  assert.equal(steps[4]!.alarm, true);
});

test("baseline retraining resumes only after the statistic returns to rest", () => {
  // 0.1 rests the baseline; the 0.9 jump lifts s to 0.35. The 0.4 runs sit
  // just under eBar+k (0.55) so s decays 0.15/run while the baseline freezes.
  const steps = runSeries([0.1, 0.9, 0.4, 0.4, 0.4]);
  const liftBar = steps[1]!.eBar;
  assert.equal(liftBar, 0.5);
  assert.ok(steps[1]!.statistic > 0);
  for (const step of steps.slice(2)) {
    assert.equal(step.eBar, liftBar, "eBar frozen while s > 0");
    assert.equal(step.state.count, 2, "no new baseline samples while elevated");
  }
  assert.equal(steps[4]!.statistic, 0, "s decayed back to rest");
  // Next run resumes folding samples into the baseline.
  const resumed = driftCusumStep(steps[4]!.state, 0.2, K, H);
  assert.equal(resumed.state.count, 3);
  assert.notEqual(resumed.eBar, liftBar);
});

test("alarms counts rising edges, not steps spent above the threshold", () => {
  // Baseline rests at 0, the 0.9 jump alarms once; the continuation 0.9
  // stays above threshold but is the same excursion — still 1 alarm. Two
  // quiet runs return s to rest, then a full-scale jump is a second edge.
  const steps = runSeries([0, 0.9, 0.9, 0, 0, 1.0]);
  assert.equal(steps[1]!.alarm, true);
  assert.equal(steps[2]!.alarm, true);
  assert.equal(steps[2]!.alarms, 1, "one continuous excursion counts once");
  assert.equal(steps[4]!.statistic, 0, "s returned to rest");
  assert.equal(steps[5]!.alarm, true);
  assert.equal(steps[5]!.alarms, 2);
});

test("non-finite input and negative tuning are rejected, never defaulted", () => {
  assert.throws(() => driftCusumStep(null, Number.NaN, K, H), RangeError);
  assert.throws(() => driftCusumStep(null, 0.1, -1, H), RangeError);
  assert.throws(() => driftCusumStep(null, 0.1, K, -1), RangeError);
});

test("the persisted-state schema round-trips well-formed state and refuses the rest", () => {
  const state = { count: 4, eBar: 0.2, s: 0.15, alarms: 1 };
  const ok = driftCusumStateSchema.safeParse(state);
  assert.ok(ok.success);
  assert.deepEqual(ok.data, state);
  for (const raw of [
    undefined,
    null,
    "cusum",
    { count: 4, eBar: 0.2, s: 0.15 },
    { count: -1, eBar: 0.2, s: 0.15, alarms: 0 },
    { count: 4, eBar: "x", s: 0.15, alarms: 0 },
    { count: 4, eBar: 0.2, s: -0.15, alarms: 0 },
  ]) {
    assert.equal(driftCusumStateSchema.safeParse(raw).success, false, JSON.stringify(raw));
  }
});

test("a constant series stays at rest with zero slack and zero threshold (#3880 r2)", () => {
  // Six identical 1/10 inputs: the naive running mean drifts to
  // 0.09999999999999999, lifting s to ~1.4e-17 and alarming on a flat series
  // when both tuning values are zero. The incremental mean keeps eBar exact.
  const steps = runSeries([0.1, 0.1, 0.1, 0.1, 0.1, 0.1], 0, 0);
  for (const step of steps) {
    assert.equal(step.eBar, 0.1, "identical samples keep the baseline bit-exact");
    assert.equal(step.statistic, 0);
    assert.equal(step.alarm, false);
  }
});
