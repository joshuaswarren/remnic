/**
 * Session-history backfill & recall-delta scorer (Workbook #191 / #15269).
 *
 * When a host (Hermes, OpenClaw, Claude Code, Codex) starts using Remnic
 * mid-life, its past conversations are still sitting in local session logs but
 * Remnic's memory has never seen them. Backfill replays those logs through the
 * existing bulk-import ingest path and scores, before and after, whether recall
 * over a multilingual question set actually improved.
 *
 * These types are shared by the source readers, the planner, the replay
 * executor, the recall scorer, and the CLI runner in this directory.
 */

export type BackfillSourceId = "hermes" | "openclaw" | "claude" | "codex";

export const BACKFILL_SOURCE_IDS: readonly BackfillSourceId[] = [
  "hermes",
  "openclaw",
  "claude",
  "codex",
];

export function isBackfillSourceId(value: string): value is BackfillSourceId {
  return (
    value === "hermes" ||
    value === "openclaw" ||
    value === "claude" ||
    value === "codex"
  );
}

export type BackfillTurnRole = "user" | "assistant";

/** One replayed message extracted from a host's session log. */
export interface BackfillTurn {
  role: BackfillTurnRole;
  text: string;
  timestamp?: string;
}

/** A session recovered from one host log file (or one SQLite session row). */
export interface BackfillSession {
  source: BackfillSourceId;
  sessionId: string;
  /** Absolute path of the log file; for Hermes state.db rows `<path>#<sessionId>`. */
  path: string;
  /** Host-specific kind label when available (e.g. Hermes `source`, Claude `sidechain`). */
  sourceKind?: string;
  startedAt?: string;
  turns: BackfillTurn[];
}

export interface BackfillSkippedSession {
  source: BackfillSourceId;
  sessionId: string;
  path: string;
  reason: BackfillSkipReason;
}

export type BackfillSkipReason =
  | "already-imported"
  | "no-replayable-turns"
  | "all-turns-already-sent"
  | "limit-reached"
  | "system-source"
  | "reserved-session-id"
  | "seen-live"
  | "date-window";

export interface BackfillSessionPlan {
  source: BackfillSourceId;
  sessionId: string;
  path: string;
  startedAt?: string;
  /** Turns whose fingerprint has not been sent yet — the replay work. */
  turns: BackfillTurn[];
  /** Turns skipped because a matching fingerprint was already sent. */
  skippedTurns: number;
}

export interface BackfillPlanTotals {
  sessionsScanned: number;
  sessionsPlanned: number;
  sessionsSkipped: number;
  turnsPlanned: number;
  turnsSkipped: number;
}

export interface BackfillPlan {
  sessions: BackfillSessionPlan[];
  skippedSessions: BackfillSkippedSession[];
  totals: BackfillPlanTotals;
}

export interface BackfillRecallLanguageTally {
  hits: number;
  total: number;
}

export interface BackfillRecallBaseline {
  recordedAt: string;
  hits: number;
  total: number;
  byLanguage: Record<string, BackfillRecallLanguageTally>;
}

/**
 * Durable backfill state, stored at `<memoryDir>/state/backfill/state.json`.
 *
 * `importedSessions` records which sessions reached Remnic (a session counts
 * as imported only after the ingest call resolved), `turnFingerprints` keeps a
 * short hash of every turn already sent (never the text), and
 * `recallBaselines` keeps the before-import recall score per question set.
 */
export interface BackfillState {
  version: 1;
  firstImportAt?: string;
  importedSessions: Record<string, Record<string, string>>;
  turnFingerprints: string[];
  recallBaselines: Record<string, BackfillRecallBaseline>;
}

export interface BackfillQuestion {
  question: string;
  answer: string;
  language?: string;
}

export interface BackfillQuestionResult {
  question: string;
  answer: string;
  language: string;
  hit: boolean;
  matchedResultIndex?: number;
}

export interface BackfillRecallScore {
  questionsHash: string;
  total: number;
  hits: number;
  rate: number;
  byLanguage: Record<string, BackfillRecallLanguageTally>;
  results: BackfillQuestionResult[];
}

export interface BackfillRecallDelta {
  hits: number;
  rate: number;
}

export interface BackfillRecallDeltaReport {
  questionsHash: string;
  baseline?: BackfillRecallBaseline;
  current: BackfillRecallScore;
  delta?: BackfillRecallDelta;
}
