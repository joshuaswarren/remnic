/**
 * COS-825 extraction demand-cut config: oversize observe-turn skip flags and
 * the hourly summary cadence. Parsed as a delegated sibling parser so
 * `config.ts` (ratchet-ceilinged) only carries a spread, and so the
 * config-contract extractor sees the keys in parser code.
 *
 * Defaults preserve pre-COS-825 behavior exactly: skip off, rate 0, cadence 1h.
 */

import { coerceBool, coerceNumber } from "./connectors/coerce.js";

export interface ExtractionDemandConfig {
  // v2.4 Extended hourly summaries (default off) — relocated from config.ts.
  hourlySummariesExtendedEnabled: boolean;
  hourlySummariesIncludeToolStats: boolean;
  hourlySummariesIncludeSystemMessages: boolean;
  hourlySummariesMaxTurnsPerRun: number;
  /** Hours between hourly-summary runs; the summary window spans the whole interval (1 = pre-COS-825). */
  hourlySummaryIntervalHours: number;
  /** Skip extraction (not storage) for observe turns longer than extractionOversizeMaxChars. */
  extractionOversizeSkipEnabled: boolean;
  /** Char threshold above which an observe turn counts as oversized. */
  extractionOversizeMaxChars: number;
  /** 0..1 share of oversized turns deterministically kept in extraction; 0 skips all. */
  extractionOversizeSampleRate: number;
}

/**
 * Cadences the cron hour-step representation can implement uniformly: the
 * step must divide 24, or the schedule wraps — a step of 5 fires at hours
 * 0, 5, 10, 15, 20 and then 0, a 4h gap that would overlap 5h summary
 * windows. Multi-day cadences need an elapsed-time scheduler and are
 * deliberately out of scope.
 */
const ALLOWED_CADENCE_HOURS = [1, 2, 3, 4, 6, 8, 12, 24];

function parseIntervalHours(value: unknown): number {
  if (value === undefined || value === null) return 1;
  const coerced = coerceNumber(value);
  if (coerced === undefined || !ALLOWED_CADENCE_HOURS.includes(coerced)) {
    throw new Error(
      `hourlySummaryIntervalHours must be one of 1, 2, 3, 4, 6, 8, 12 or 24 (the cron hour step must divide the day for a uniform window); got ${JSON.stringify(value)}`,
    );
  }
  return coerced;
}

function parsePositiveIntegerField(value: unknown, keyName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const coerced = coerceNumber(value);
  if (coerced === undefined || !Number.isFinite(coerced) || !Number.isInteger(coerced) || coerced <= 0) {
    throw new Error(`${keyName} must be a positive integer; got ${JSON.stringify(value)}`);
  }
  return coerced;
}

function parseUnitInterval(value: unknown, keyName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const coerced = coerceNumber(value);
  if (coerced === undefined || !Number.isFinite(coerced) || coerced < 0 || coerced > 1) {
    throw new Error(`${keyName} must be a number between 0 and 1; got ${JSON.stringify(value)}`);
  }
  return coerced;
}

export function parseExtractionDemandConfig(cfg: Record<string, unknown>): ExtractionDemandConfig {
  return {
    hourlySummariesExtendedEnabled: cfg.hourlySummariesExtendedEnabled === true,
    hourlySummariesIncludeToolStats: cfg.hourlySummariesIncludeToolStats === true,
    hourlySummariesIncludeSystemMessages: cfg.hourlySummariesIncludeSystemMessages === true,
    hourlySummariesMaxTurnsPerRun:
      typeof cfg.hourlySummariesMaxTurnsPerRun === "number" ? cfg.hourlySummariesMaxTurnsPerRun : 200,
    hourlySummaryIntervalHours: parseIntervalHours(cfg.hourlySummaryIntervalHours),
    extractionOversizeSkipEnabled: coerceBool(cfg.extractionOversizeSkipEnabled, "extractionOversizeSkipEnabled") === true,
    extractionOversizeMaxChars:
      parsePositiveIntegerField(cfg.extractionOversizeMaxChars, "extractionOversizeMaxChars") ?? 6000,
    extractionOversizeSampleRate:
      parseUnitInterval(cfg.extractionOversizeSampleRate, "extractionOversizeSampleRate") ?? 0,
  };
}
