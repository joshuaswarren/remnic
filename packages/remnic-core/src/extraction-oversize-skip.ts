/**
 * COS-825: oversize observe-turn extraction skip.
 *
 * Observe capture floods the extraction LLM: a small share of oversized turns
 * carries most of the characters (production sample: >6000 chars = 6.4% of
 * turns / 47.6% of chars), and `extractionCallMaxChars` truncates that content
 * anyway. When `extractionOversizeSkipEnabled` is on, oversized turns are
 * excluded from extraction-buffer ADMISSION on the buffered observe path —
 * transcript/LCM storage is untouched, only LLM extraction skips them — and
 * every skip is appended to a durable JSONL replay log
 * (`state/extraction-skipped/YYYY-MM-DD.jsonl`) so the turn can be replayed
 * later (`remnic extraction replay-skipped`).
 *
 * Deterministic sampling keeps a configurable share (`extractionOversizeSampleRate`)
 * of oversized turns in extraction: the decision is a hash of the turn identity
 * (fingerprint, or session+timestamp+role+index), stable across restarts.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { sessionStoragePaths } from "./session-identity.js";
import { bufferSessionFileName } from "./storage/buffer-session-files.js";
import type { BufferTurn, PluginConfig } from "./types.js";

/** One admission-excluded oversized turn, with the pins needed for later replay. */
export interface SkippedOversizeTurn {
  bufferKey: string;
  turn: BufferTurn;
  /** Position of the turn within its session batch (id part of the sampling identity). */
  index: number;
  writeNamespace?: string;
  principalOverride?: string;
  /**
   * Namespace-scoped transcript session key the durable copy lives under
   * (may differ from bufferKey); also the fingerprint's session component.
   */
  transcriptSessionKey?: string;
  /** sha256 of transcriptSessionKey\0role\0content — the transcript line's dedupe identity. */
  contentFingerprint?: string;
  /** Trusted source identity from the observe request; replay must keep it. */
  sourceConnector?: string;
}

export interface OversizeSkipLogOutcome {
  dir: string;
  count: number;
}

/** Replay-log file for one UTC day (`state/extraction-skipped/YYYY-MM-DD.jsonl`). */
export function oversizeSkipLogPath(memoryDir: string, date: string): string {
  return path.join(memoryDir, "state", "extraction-skipped", `${date}.jsonl`);
}

/** Maps a turn identity onto [0, 1) deterministically (sha256, top 53 bits). */
export function sampleUnit(key: string): number {
  const digest = createHash("sha256").update(key).digest();
  return Number(digest.readBigUInt64BE(0) >> 11n) / 2 ** 53;
}

function samplingIdentity(bufferKey: string, turn: BufferTurn, index: number): string {
  if (turn.turnFingerprint !== undefined && turn.turnFingerprint.length > 0) {
    return turn.turnFingerprint;
  }
  return `${bufferKey}:${turn.timestamp}:${turn.role}:${index}`;
}

/** Narrow gate view of PluginConfig — the extraction-demand flags only. */
export type OversizeSkipConfig = Pick<
  PluginConfig,
  "extractionOversizeSkipEnabled" | "extractionOversizeMaxChars" | "extractionOversizeSampleRate"
>;

/** True when this observe turn must skip LLM extraction (oversize + not sampled in). */
export function isOversizeTurnSkipped(
  oversize: OversizeSkipConfig,
  bufferKey: string,
  turn: BufferTurn,
  index: number,
): boolean {
  if (oversize.extractionOversizeSkipEnabled !== true) return false;
  if (turn.content.length <= oversize.extractionOversizeMaxChars) return false;
  const rate = oversize.extractionOversizeSampleRate;
  if (rate > 0 && sampleUnit(samplingIdentity(bufferKey, turn, index)) < rate) return false;
  return true;
}

function transcriptPathFor(memoryDir: string, sessionKey: string, date: string): string {
  const paths = sessionStoragePaths(sessionKey);
  return path.join(memoryDir, "transcripts", paths.dir, `${date}.jsonl`);
}

/** The JSONL contract of one skip-log line (parsed by extraction-skip-replay.ts). */
export interface SkipLogEntry {
  sessionKey: string;
  turnIndex: number;
  timestamp: string;
  role: string;
  charLength: number;
  reason: string;
  oversizeMaxChars: number;
  transcriptPath: string;
  bufferPath: string;
  skippedAt: string;
  writeNamespace?: string;
  principalOverride?: string;
  transcriptSessionKey?: string;
  contentFingerprint?: string;
  sourceConnector?: string;
}

/**
 * Retry-window dedupe, mirroring ObserveTranscriptPersister's bounded FIFO:
 * the log is appended BEFORE admission records its idempotency key, so a
 * client retry within this window must not write the same fingerprint twice.
 * The key includes the destination directory: two plugin instances in one
 * process with different memory dirs must never suppress each other's
 * records. Across a restart the window is empty and a duplicate line can
 * appear; recovery dedupes by fingerprint.
 */
const LOGGED_FINGERPRINT_TTL_MS = 10 * 60 * 1000;
const LOGGED_FINGERPRINT_MAX = 8192;
const loggedFingerprints = new Map<string, number>();

function fingerprintRecentlyLogged(destinationDir: string, fingerprint: string | undefined): boolean {
  if (fingerprint === undefined) return false;
  const seenAt = loggedFingerprints.get(`${destinationDir}\u0000${fingerprint}`);
  if (seenAt !== undefined && Date.now() - seenAt < LOGGED_FINGERPRINT_TTL_MS) return true;
  if (seenAt !== undefined) loggedFingerprints.delete(`${destinationDir}\u0000${fingerprint}`);
  return false;
}

function rememberLoggedFingerprints(destinationDir: string, records: readonly SkippedOversizeTurn[]): void {
  for (const record of records) {
    if (record.contentFingerprint === undefined) continue;
    if (loggedFingerprints.size >= LOGGED_FINGERPRINT_MAX) {
      const oldest = loggedFingerprints.keys().next().value;
      if (oldest !== undefined) loggedFingerprints.delete(oldest);
    }
    loggedFingerprints.set(`${destinationDir}\u0000${record.contentFingerprint}`, Date.now());
  }
}

/**
 * One append chain per destination store: concurrent observe ingests for the
 * same memory dir serialize their log writes, so overlapping calls cannot
 * interleave the retry-window check and double-log a record.
 */
const appendQueues = new Map<string, Promise<unknown>>();

function enqueueAppend(
  dir: string,
  task: () => Promise<OversizeSkipLogOutcome>,
): Promise<OversizeSkipLogOutcome> {
  const prev = appendQueues.get(dir) ?? Promise.resolve();
  const next = prev.then(task);
  appendQueues.set(
    dir,
    next.catch(() => undefined),
  );
  return next;
}

/**
 * Append the skip records to the durable replay log (one file per capture
 * day; one `appendFile` per file so concurrent ingests interleave whole
 * lines). The transcript and buffer paths let an operator (or
 * `remnic extraction replay-skipped`) find the durable copy later.
 */
export function recordSkippedOversizeTurns(
  memoryDir: string,
  oversize: OversizeSkipConfig,
  skipped: readonly SkippedOversizeTurn[],
): Promise<OversizeSkipLogOutcome> {
  const dir = path.join(memoryDir, "state", "extraction-skipped");
  if (skipped.length === 0) return Promise.resolve({ dir, count: 0 });
  return enqueueAppend(dir, async () => {
    const linesByDate = new Map<string, string[]>();
    const appendedByDate = new Map<string, SkippedOversizeTurn[]>();
    const skippedAt = new Date().toISOString();
    const appended: SkippedOversizeTurn[] = [];
    const batchSeen = new Set<string>();
    for (const record of skipped) {
      // A batch can carry the same oversized turn twice (client re-POST);
      // write its record once, keyed by content identity.
      const batchKey = record.contentFingerprint ?? `${record.bufferKey}:${record.index}`;
      if (batchSeen.has(batchKey)) continue;
      batchSeen.add(batchKey);
      if (fingerprintRecentlyLogged(dir, record.contentFingerprint)) continue;
      const { bufferKey, turn, index, writeNamespace, principalOverride, transcriptSessionKey, contentFingerprint } = record;
      // The transcript persister rotates files by APPEND date and stamps its
      // own time, so the durable copy of this turn lives in today's file —
      // not the capture-timestamp day.
      const date = skippedAt.slice(0, 10);
      const entry: SkipLogEntry = {
        sessionKey: bufferKey,
        turnIndex: index,
        timestamp: turn.timestamp,
        role: turn.role,
        charLength: turn.content.length,
        reason: "oversize",
        oversizeMaxChars: oversize.extractionOversizeMaxChars,
        transcriptPath: transcriptPathFor(memoryDir, transcriptSessionKey ?? bufferKey, date),
        bufferPath: path.join(memoryDir, "state", "buffer", bufferSessionFileName(bufferKey)),
        skippedAt,
      };
      if (writeNamespace !== undefined) entry.writeNamespace = writeNamespace;
      if (principalOverride !== undefined) entry.principalOverride = principalOverride;
      if (transcriptSessionKey !== undefined) entry.transcriptSessionKey = transcriptSessionKey;
      if (contentFingerprint !== undefined) entry.contentFingerprint = contentFingerprint;
      if (record.sourceConnector !== undefined) entry.sourceConnector = record.sourceConnector;
      const lines = linesByDate.get(date) ?? [];
      lines.push(JSON.stringify(entry));
      linesByDate.set(date, lines);
      const dateRecords = appendedByDate.get(date) ?? [];
      dateRecords.push(record);
      appendedByDate.set(date, dateRecords);
      appended.push(record);
    }
    if (linesByDate.size === 0) return { dir, count: 0 };
    await mkdir(dir, { recursive: true });
    // Remember each date's fingerprints the moment its file is durable: a
    // failure on a LATER date must not cause an earlier date's records to be
    // rewritten (and duplicated) by the retry.
    for (const [date, lines] of linesByDate) {
      await appendFile(oversizeSkipLogPath(memoryDir, date), `${lines.join("\n")}\n`, "utf-8");
      rememberLoggedFingerprints(dir, appendedByDate.get(date) ?? []);
    }
    return { dir, count: appended.length };
  });
}
