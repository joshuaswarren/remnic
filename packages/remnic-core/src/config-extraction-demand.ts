/**
 * COS-825 extraction demand-cut config: oversize observe-turn skip flags and
 * the hourly summary cadence. Parsed as a delegated sibling parser so
 * `config.ts` (ratchet-ceilinged) only carries a spread, and so the
 * config-contract extractor sees the keys in parser code.
 *
 * Defaults preserve pre-COS-825 behavior exactly: skip off, rate 0, cadence 1h.
 */

import { coerceBool, coerceNumber } from "./connectors/coerce.js";
import type { ExtractionDemandConfig } from "./extraction-span-config.js";

/**
 * Raw config surface handed to delegated parsers by parseConfig. Fields are
 * explicitly unknown: this interface IS the parsing boundary for the keys it
 * names.
 */
interface RawConfig {
  hourlySummariesExtendedEnabled?: unknown;
  hourlySummariesIncludeToolStats?: unknown;
  hourlySummariesIncludeSystemMessages?: unknown;
  hourlySummariesMaxTurnsPerRun?: unknown;
  hourlySummaryIntervalHours?: unknown;
  extractionOversizeSkipEnabled?: unknown;
  extractionOversizeMaxChars?: unknown;
  extractionOversizeSampleRate?: unknown;
}

/**
 * Cadences the cron hour-step representation can implement uniformly: the
 * step must divide 24 — a step of 5 fires at hours 0, 5, 10, 15, 20 and then
 * 0, a 4h gap that would overlap 5h summary windows. Multi-day cadences need
 * an elapsed-time scheduler and are deliberately out of scope.
 */
const ALLOWED_CADENCE_HOURS = [1, 2, 3, 4, 6, 8, 12, 24];

function intervalHoursFrom(cfg: RawConfig): number {
  if (cfg.hourlySummaryIntervalHours === undefined || cfg.hourlySummaryIntervalHours === null) return 1;
  const coerced = coerceNumber(cfg.hourlySummaryIntervalHours);
  const allowed = ALLOWED_CADENCE_HOURS.find((hour) => hour === coerced);
  if (allowed === undefined) {
    throw new Error(
      `hourlySummaryIntervalHours must be one of 1, 2, 3, 4, 6, 8, 12 or 24 (the cron hour step must divide the day for a uniform window); got ${JSON.stringify(cfg.hourlySummaryIntervalHours)}`
    );
  }
  return allowed;
}

function maxTurnsPerRunFrom(cfg: RawConfig): number {
  const coerced = coerceNumber(cfg.hourlySummariesMaxTurnsPerRun);
  // Equality with the coerced value keeps the moved config.ts semantics: a
  // real number (any finite one) is honored, anything else — including a
  // numeric string — falls back to 200 silently.
  return coerced !== undefined && coerced === cfg.hourlySummariesMaxTurnsPerRun ? coerced : 200;
}

function positiveIntFrom(cfg: RawConfig, key: "extractionOversizeMaxChars"): number | undefined {
  const raw = cfg[key];
  if (raw === undefined || raw === null) return undefined;
  const coerced = coerceNumber(raw);
  // Identity against the raw value keeps the original "must be a number"
  // semantics: a numeric string coerces but never equals its raw form.
  // The upper bound matches the manifest constraint (100000).
  if (coerced === undefined || !Number.isInteger(coerced) || coerced <= 0 || coerced > 100000 || coerced !== raw) {
    throw new Error(`${key} must be a positive integer up to 100000; got ${JSON.stringify(raw)}`);
  }
  return coerced;
}

function unitIntervalFrom(cfg: RawConfig, key: "extractionOversizeSampleRate"): number | undefined {
  const raw = cfg[key];
  if (raw === undefined || raw === null) return undefined;
  const coerced = coerceNumber(raw);
  // Same identity check as positiveIntFrom: numeric strings are rejected,
  // not silently reinterpreted.
  if (coerced === undefined || coerced < 0 || coerced > 1 || coerced !== raw) {
    throw new Error(`${key} must be a number between 0 and 1; got ${JSON.stringify(raw)}`);
  }
  return coerced;
}

/**
 * Recall lookback for the summaries section. A summary is stamped with its
 * WINDOW START, which at cadence N sits up to N-1 hours before the run that
 * writes it; extending the resolved lookback by that skew keeps every fresh
 * summary recallable for the configured hours after it is WRITTEN. At the
 * default cadence 1 this is exactly the resolved value (review: cadence 24
 * hid new summaries from recall entirely).
 */
/** The fixed-offset zone the auto-registered hourly-summary cron runs on (no DST; see the wFC review on PR #3720). */
export const HOURLY_SUMMARY_CRON_TZ = "Etc/GMT+6";

export function summariesRecallLookbackHours(resolvedHours: number, cadenceHours: number | undefined): number {
  // 0 (or negative) is the documented disable value: cadence must never
  // revive it (review P1 — zero-value semantics are a compatibility contract).
  if (resolvedHours <= 0) return resolvedHours;
  const cadence = cadenceHours !== undefined && Number.isInteger(cadenceHours) && cadenceHours >= 1 ? cadenceHours : 1;
  // A summary is stamped with its window START, whose age at write time is
  // up to the FULL cadence (start is floored to the hour and the run lands
  // minutes later), so the margin is the whole cadence, not cadence-1
  // (review: cadence 24 + default recall left a daily hole before each run).
  return resolvedHours + (cadence > 1 ? cadence : 0);
}

export function parseExtractionDemandConfig(cfg: RawConfig): ExtractionDemandConfig {
  return {
    hourlySummariesExtendedEnabled:
      coerceBool(cfg.hourlySummariesExtendedEnabled, "hourlySummariesExtendedEnabled") === true,
    hourlySummariesIncludeToolStats:
      coerceBool(cfg.hourlySummariesIncludeToolStats, "hourlySummariesIncludeToolStats") === true,
    hourlySummariesIncludeSystemMessages:
      coerceBool(cfg.hourlySummariesIncludeSystemMessages, "hourlySummariesIncludeSystemMessages") === true,
    hourlySummariesMaxTurnsPerRun: maxTurnsPerRunFrom(cfg),
    hourlySummaryIntervalHours: intervalHoursFrom(cfg),
    extractionOversizeSkipEnabled:
      coerceBool(cfg.extractionOversizeSkipEnabled, "extractionOversizeSkipEnabled") === true,
    extractionOversizeMaxChars: positiveIntFrom(cfg, "extractionOversizeMaxChars") ?? 6000,
    extractionOversizeSampleRate: unitIntervalFrom(cfg, "extractionOversizeSampleRate") ?? 0,
  };
}
