/**
 * Standing Obligation & Staleness Watchdog types.
 *
 * A watchdog rule watches one operator file (a standing artifact or
 * obligation surface) and goes stale when it stops moving: `mtime` rules
 * require the file's modification time inside a max-age window, `growth`
 * rules require the line count to grow within the window (row-count delta).
 * Rules persist in the identity register `identity/standing-watchdog.md`,
 * a sibling of the continuity improvement-loop register, and are gated by
 * the same `identityContinuityEnabled` config flag.
 */

export type WatchdogRuleKind = "mtime" | "growth";

export type WatchdogRuleStatus = "active" | "paused" | "retired";

export interface WatchdogRule {
  id: string;
  kind: WatchdogRuleKind;
  /** File to watch. Absolute, or resolved against the storage memory dir. */
  target: string;
  /** Freshness window in hours. Stale when the target has not moved inside it. */
  maxAgeHours: number;
  /** What this artifact is for — surfaced in findings so a reader knows what went stale. */
  note?: string;
  status: WatchdogRuleStatus;
  /** growth baseline: the last observed row/line count. */
  lastCount?: number;
  /** growth baseline: when lastCount last changed (ISO). Staleness is measured from here. */
  lastCountAt?: string;
}

export interface WatchdogRuleUpsertInput {
  id: string;
  /** Raw spellings parsed at the boundary; normalizeWatchdogRule validates the union. */
  kind: string;
  target: string;
  maxAgeHours: number;
  note?: string;
  status?: string;
  /** growth baseline fields preserved through upserts; owned by the evaluator, not callers. */
  lastCount?: number;
  lastCountAt?: string;
}

export type WatchdogFindingReason =
  | "missing"
  | "mtime-overdue"
  | "growth-stalled"
  | "unreadable";

export interface WatchdogFinding {
  ruleId: string;
  kind: WatchdogRuleKind;
  target: string;
  reason: WatchdogFindingReason;
  /** One-line human summary, e.g. "mtime 52.3h ago exceeds 24h window". */
  detail: string;
}

export interface WatchdogReport {
  generatedAt: string;
  rulesChecked: number;
  findings: WatchdogFinding[];
}

export interface WatchdogScanResult {
  enabled: boolean;
  reason?: string;
  report?: WatchdogReport;
}

export interface WatchdogRuleUpsertResult {
  enabled: boolean;
  reason?: string;
  saved?: boolean;
  rule?: WatchdogRule;
}
