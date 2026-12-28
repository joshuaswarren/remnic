/**
 * Alarm-guarded frozen-baseline CUSUM gating (issue #218 — WB entry).
 *
 * Clean-room implementation of the one-sided Page (1954) cumulative-sum
 * change detector with a frozen baseline. No external code: the update rule
 * below is written directly from the detector's definition.
 *
 * Semantics:
 *   - S accumulates each observation's excess over (baseline + slack k).
 *   - The baseline is an EMA of observations updated ONLY while S === 0; once
 *     S goes positive the baseline freezes, so a sustained shift cannot drag
 *     its own reference level and hide inside it.
 *   - An alarm fires when S >= h; S then resets to zero while the baseline
 *     keeps the in-control estimate it had before the run started.
 *
 * Consumer: entity-contradiction supersede gating — per-entity observations
 * across writes, so a single marginal judge verdict cannot retire a settled
 * fact while persistent contradiction reliably triggers re-evaluation.
 *
 * This is a per-observation variant, distinct from the run-level
 * `driftCusumStep` used by the drift scan: S is computed against the PRIOR
 * baseline before any baseline update, so the first excursion starts
 * accumulating instead of being absorbed into the baseline mean — a constant
 * marginal-verdict regime still alarms, which is the property the gate needs.
 */

import path from "node:path";

import { z } from "zod";

import { coerceBool, coerceNumber } from "../connectors/coerce.js";
import { readJsonFile, writeJsonFileAtomic } from "../json-store.js";
import { log } from "../logger.js";

/** Detector tuning shared by every CUSUM gate. */
export interface CusumTuning {
  /** EMA weight for the in-control baseline, in (0, 1]. Default 0.5. */
  baselineAlpha: number;
  /** Slack k subtracted from each observation's excess. >= 0. Default 0.3. */
  slack: number;
  /** Alarm threshold h. > 0. Default 0.6. */
  alarm: number;
}

export const DEFAULT_CUSUM_TUNING: CusumTuning = {
  baselineAlpha: 0.5,
  slack: 0.3,
  alarm: 0.6,
};

/** Per-key accumulator: the learned baseline plus the running sum S. */
export interface CusumAccumulator {
  /** EMA estimate of the in-control signal level; frozen while `s > 0`. */
  baseline: number;
  /** One-sided accumulated excess over `baseline + slack`. */
  s: number;
}

export const CUSUM_INITIAL: CusumAccumulator = { baseline: 0, s: 0 };

export interface CusumStep {
  next: CusumAccumulator;
  /** True when the post-update S reached the alarm threshold (S resets). */
  alarmed: boolean;
}

/**
 * Advance the detector with one observation.
 *
 * S is computed against the PRIOR baseline; the baseline learns from the
 * observation only when S stays at zero (the observation counts as
 * in-control). When S crosses zero the baseline freezes — the detector's
 * namesake property — so drift observations never weaken their own alarm.
 */
export function cusumObserve(
  prev: CusumAccumulator,
  observation: number,
  tuning: CusumTuning = DEFAULT_CUSUM_TUNING,
): CusumStep {
  // A non-finite observation (NaN/±Infinity — a verdict score the judge never
  // produced) carries no signal: the accumulator advances unchanged rather
  // than letting one bad write poison baseline and S forever.
  if (!Number.isFinite(observation)) {
    return { next: prev, alarmed: false };
  }
  const s = Math.max(0, prev.s + (observation - prev.baseline) - tuning.slack);
  if (s > 0) {
    // The epsilon keeps a boundary hit (e.g. three 0.2 accumulations landing
    // at 0.5999999999999999) alarmed — thresholds are O(1), far above 1e-9.
    const alarmed = s + 1e-9 >= tuning.alarm;
    return {
      next: { baseline: prev.baseline, s: alarmed ? 0 : s },
      alarmed,
    };
  }
  return {
    next: {
      baseline: prev.baseline + tuning.baselineAlpha * (observation - prev.baseline),
      s: 0,
    },
    alarmed: false,
  };
}

/** Persisted per-key accumulator entry. `key` namespaces the signal source. */
export interface CusumGateEntry extends CusumAccumulator {
  key: string;
  observedAt: string;
}

/** Cap on persisted keys — a pathological key fan-out cannot grow the file forever. */
const CUSUM_GATE_MAX_ENTRIES = 1000;

const cusumGateEntrySchema = z.object({
  key: z.string(),
  baseline: z.number().finite(),
  s: z.number().finite(),
  observedAt: z.string(),
});

const cusumGateFileSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string(),
  entries: z.array(cusumGateEntrySchema),
});

/** Gate state files live beside the other `state/` markers for a storage dir. */
export function cusumGateStatePath(storageDir: string, name: string): string {
  return path.join(storageDir, "state", `${name}.json`);
}

/**
 * Per-process mutexes keyed by state-file path, serializing the full
 * read-modify-write of a gate state file. The atomic writer alone only
 * makes the file replacement atomic; two concurrent extractions reading the
 * same snapshot and each writing the whole entries array would lose the
 * other call's observation. In-process only: cross-process contention (a
 * second daemon on the same dir) still races, which is why the write is
 * also made to report success/failure rather than assume persistence.
 */
const cusumGateLocks = new Map<string, Promise<void>>();

export async function withCusumGateLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = cusumGateLocks.get(filePath) ?? Promise.resolve();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const tail = previous.then(() => held);
  cusumGateLocks.set(filePath, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    // Drop the chain tail when nothing else queued behind this holder.
    if (cusumGateLocks.get(filePath) === tail) {
      cusumGateLocks.delete(filePath);
    }
  }
}

/**
 * Outcome of reading persisted accumulators. `entries` covers the intended
 * fallbacks (absent file, malformed content); `error` is a distinct result
 * for a read failure on an existing file, so the caller can skip the
 * read-modify-write instead of replacing an unread snapshot with only the
 * current entity and deleting every other entity's accumulated evidence.
 */
export type CusumGateReadResult =
  | { ok: true; entries: CusumGateEntry[] }
  | { ok: false; error: unknown };

export async function readCusumGateEntries(filePath: string): Promise<CusumGateReadResult> {
  let raw: unknown;
  try {
    raw = await readJsonFile(filePath);
  } catch (err) {
    // `readJsonFile` parses, so a SyntaxError is malformed content — the
    // intended fallback. ENOENT is the absent-file fallback. Anything else
    // (EACCES, EIO, injected read failures) is a read failure on an
    // existing file: surface it distinctly.
    // SAFETY: ErrnoException is a structural superset of Error; `.code` is
    // undefined on non-fsm errors, which fails the ENOENT check cleanly.
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
      log.warn(`[cusum-gate] ignoring malformed gate state at ${filePath}`);
      return { ok: true, entries: [] };
    }
    return { ok: false, error: err };
  }
  const parsed = cusumGateFileSchema.safeParse(raw);
  if (!parsed.success) {
    log.warn(`[cusum-gate] ignoring malformed gate state at ${filePath}`);
    return { ok: true, entries: [] };
  }
  return { ok: true, entries: parsed.data.entries };
}

/**
 * Persist accumulators atomically. Pure-zero entries (no learned baseline and
 * no accumulated excess) carry no signal and are dropped; beyond the entry
 * cap the least-recently-observed keys are dropped first. A failed write is
 * logged, never thrown, and reported as `false`: the previous accumulator
 * stays on disk, so the caller must not treat the transition as persisted
 * (or authorize from state that was never written).
 */
export async function writeCusumGateEntries(
  filePath: string,
  entries: readonly CusumGateEntry[],
  updatedAt: string,
): Promise<boolean> {
  const live = entries.filter((entry) => entry.s > 0 || entry.baseline !== 0);
  if (live.length > CUSUM_GATE_MAX_ENTRIES) {
    // Least-recently-observed first; the key tiebreak keeps equal timestamps
    // deterministic (an equal-timestamp pair must never compare a<b and b<a).
    live.sort((a, b) =>
      a.observedAt === b.observedAt
        ? a.key < b.key ? -1 : a.key > b.key ? 1 : 0
        : a.observedAt < b.observedAt ? 1 : -1,
    );
    live.length = CUSUM_GATE_MAX_ENTRIES;
  }
  try {
    await writeJsonFileAtomic(filePath, { schemaVersion: 1, updatedAt, entries: live });
    return true;
  } catch (err) {
    log.warn(
      `[cusum-gate] failed to persist gate state to ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

const boolish = z.union([z.boolean(), z.string()]).transform((value, ctx) => {
  const coerced = coerceBool(value);
  if (coerced === undefined) {
    ctx.issues.push({
      code: "custom",
      message: `must be a boolean (or "true"/"false"/"1"/"0"/"yes"/"no"/"on"/"off"); got ${JSON.stringify(value)}`,
      input: value,
    });
    return z.NEVER;
  }
  return coerced;
});

function numberish(validate: (n: number) => boolean, hint: string) {
  return z.union([z.number(), z.string()]).transform((value, ctx) => {
    const coerced = coerceNumber(value);
    if (coerced === undefined || !Number.isFinite(coerced) || !validate(coerced)) {
      ctx.issues.push({
        code: "custom",
        message: `must be ${hint}; got ${JSON.stringify(value)}`,
        input: value,
      });
      return z.NEVER;
    }
    return coerced;
  });
}

/**
 * Shared `cusum` sub-block schema: the detector tuning, defaulted per field so
 * partial blocks are valid. `.strict()` at the call site keeps typo'd keys
 * loud rather than silently ignored.
 */
export const cusumTuningSchema = z.object({
  baselineAlpha: numberish((n) => n > 0 && n <= 1, "a number in (0, 1]")
    .nullish()
    .transform((value) => value ?? DEFAULT_CUSUM_TUNING.baselineAlpha),
  slack: numberish((n) => n >= 0, "a number >= 0")
    .nullish()
    .transform((value) => value ?? DEFAULT_CUSUM_TUNING.slack),
  alarm: numberish((n) => n > 0, "a positive number")
    .nullish()
    .transform((value) => value ?? DEFAULT_CUSUM_TUNING.alarm),
});

/** `enabled` flag schema shared by both CUSUM gate config blocks. */
export const cusumEnabledSchema = boolish
  .nullish()
  .transform((value) => value ?? true);
