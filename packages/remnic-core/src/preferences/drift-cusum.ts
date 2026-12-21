import { z } from "zod";

/**
 * Alarm-guarded frozen-baseline CUSUM (Workbook #218, "ThermalClay" clean-room).
 *
 * The preference drift scan emits one scalar signal per run — the share of
 * classified candidates that came back `drifted`. A single elevated run is
 * noise (a batch of legitimately shifting preferences can drift together);
 * what matters is a *sustained* lift above the deployment's own baseline.
 * CUSUM is the classic detector for that: it accumulates excess signal and
 * alarms only when the accumulation outlasts the slack allowance.
 *
 * The two-line core:
 *
 *   s = max(0, s + e - eBar - slack)          // accumulate excess drift rate
 *   alarm = s > threshold                     // sustained lift, not a spike
 *
 * The guard: while `s > 0` the baseline mean `eBar` is FROZEN — it only
 * retrains while the statistic sits at rest (`s === 0`). Without the freeze a
 * slowly-rising drift regime would feed back into its own baseline and the
 * statistic would chase a moving target it could never outrun. Freezing
 * means the baseline reflects the pre-alarm regime and the excursion is
 * measured against it honestly.
 *
 * State is persisted in the drift marker (`state/preference-drift.json`) so
 * the series is built across real apply runs; shadow runs preview the step
 * without persisting (same no-writes contract as the rest of the scan).
 */

export interface DriftCusumState {
  /** Samples folded into `eBar`. Grows only while `s === 0`. */
  count: number;
  /** Baseline mean of the per-run drift fraction. Frozen while `s > 0`. */
  eBar: number;
  /** CUSUM statistic: accumulated excess drift fraction above slack. */
  s: number;
  /** Total alarm rising edges across the persisted history. */
  alarms: number;
}

export interface DriftCusumStepResult {
  /** Statistic input for this step (the run's drifted fraction). */
  input: number;
  /** Statistic after this step. */
  statistic: number;
  /** Baseline mean applied to this step. */
  eBar: number;
  /** True when `eBar` did not retrain because `s` was already elevated. */
  baselineFrozen: boolean;
  /** `s > threshold` after this step. */
  alarm: boolean;
  /** Rising edges counted in the persisted history (inclusive). */
  alarms: number;
  /** Next persisted state. */
  state: DriftCusumState;
}

const ZERO_STATE: DriftCusumState = { count: 0, eBar: 0, s: 0, alarms: 0 };

/**
 * Persisted-state contract for the marker file. Decoding lives in the
 * schema itself so callers never hand-roll dictionary checks — malformed
 * state fails `safeParse` and drops to a cold start, matching the marker
 * reader's absent-state convention.
 */
export const driftCusumStateSchema = z.object({
  count: z.number().int().nonnegative(),
  eBar: z.number().finite(),
  s: z.number().nonnegative(),
  alarms: z.number().int().nonnegative(),
});

/**
 * Advance the CUSUM one step. `e` is the run's drift fraction in [0, 1];
 * `slack` is the per-run rise absorbed before accumulation; `threshold` is
 * the alarm level on the accumulated statistic.
 */
export function driftCusumStep(
  prev: DriftCusumState | null | undefined,
  e: number,
  slack: number,
  threshold: number,
): DriftCusumStepResult {
  if (!Number.isFinite(e)) {
    throw new RangeError(`cusum input must be finite (got ${e})`);
  }
  if (!Number.isFinite(slack) || slack < 0) {
    throw new RangeError(`cusum slack must be a finite number >= 0 (got ${slack})`);
  }
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new RangeError(`cusum threshold must be a finite number >= 0 (got ${threshold})`);
  }
  const p = prev ?? ZERO_STATE;
  // Alarm guard: `eBar` retrains only at rest. Once the statistic lifts off
  // zero the baseline freezes so the drift regime cannot retrain it away.
  const baselineFrozen = p.s > 0;
  const count = baselineFrozen ? p.count : p.count + 1;
  // Incremental (Welford) mean: keeps identical samples bit-exact. The naive
  // `(p.eBar * p.count + e) / count` drifts to 0.09999999999999999 on six
  // 0.1 inputs, which with slack=threshold=0 lifts `s` to 1.4e-17 and alarms
  // on a constant series (#3880 r2).
  const eBar = baselineFrozen ? p.eBar : p.eBar + (e - p.eBar) / count;
  const s = Math.max(0, p.s + e - eBar - slack);
  const alarm = s > threshold;
  return {
    input: e,
    statistic: s,
    eBar,
    baselineFrozen,
    alarm,
    alarms: p.alarms + (alarm && p.s <= threshold ? 1 : 0),
    state: { count, eBar, s, alarms: p.alarms + (alarm && p.s <= threshold ? 1 : 0) },
  };
}


