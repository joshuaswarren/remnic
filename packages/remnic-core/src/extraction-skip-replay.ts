/**
 * COS-825: read back the durable extraction-skip replay log and recover the
 * skipped turns from the transcript store.
 *
 * The skip log records WHERE each excluded turn lives (transcript path) but
 * not its content — transcript storage stays the single durable copy. This
 * module re-pairs log entries with their transcript lines so a replay runner
 * can re-ingest them through the immediate replay path (which bypasses the
 * oversize skip). Recovery matches on the transcript line's own dedupe
 * fingerprint — sha256(namespace-scoped sessionKey, role, content) recorded
 * as `contentFingerprint` — never on timestamps (the persister stamps its
 * own append time), so a wrong line cannot silently match.
 */

import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { observeTranscriptFingerprint } from "./access-observe-transcript.js";
import type { ReplayTurn } from "./replay/types.js";

/**
 * One line of `state/extraction-skipped/YYYY-MM-DD.jsonl` (writer:
 * extraction-oversize-skip.ts). The five fields the recovery needs are
 * required; the writer's forensic extras stay optional so older logs parse.
 */
const SkipRecordSchema = z
  .object({
    sessionKey: z.string().optional(),
    turnIndex: z.number().optional(),
    timestamp: z.string().optional(),
    role: z.string().optional(),
    charLength: z.number().optional(),
    transcriptPath: z.string().optional(),
    bufferPath: z.string().optional(),
    skippedAt: z.string().optional(),
    reason: z.string().optional(),
    oversizeMaxChars: z.number().optional(),
    writeNamespace: z.string().optional(),
    principalOverride: z.string().optional(),
    transcriptSessionKey: z.string().optional(),
    contentFingerprint: z.string().optional(),
    sourceConnector: z.string().optional(),
    codingContext: z
      .object({
        projectId: z.string(),
        branch: z.string().nullable(),
        rootPath: z.string(),
        defaultBranch: z.string().nullable(),
        remote: z.boolean().optional(),
      })
      .optional(),
    scopeProfileIdentity: z
      .object({
        profileId: z.string(),
        writeLayer: z.string(),
        writeNamespace: z.string(),
      })
      .optional(),
  })
  // Two ledger line kinds: an oversize skip record (identity fields + where
  // the durable copy lives) and a replay completion marker (fingerprint +
  // when). Anything else is malformed.
  .refine(
    (record) => {
      if (record.reason === "replayed") return record.contentFingerprint !== undefined;
      return (
        record.sessionKey !== undefined &&
        record.timestamp !== undefined &&
        record.role !== undefined &&
        record.charLength !== undefined &&
        record.transcriptPath !== undefined
      );
    },
    { message: "line is neither an oversize record nor a replayed marker" }
  );

export type ExtractionSkipRecord = z.infer<typeof SkipRecordSchema>;

/** Transcript JSONL line: only the identity fields recovery matches on. */
const TranscriptLineSchema = z.object({
  role: z.string().optional(),
  content: z.string().optional(),
  timestamp: z.string().optional(),
  sessionKey: z.string().optional(),
});

type TranscriptLine = z.infer<typeof TranscriptLineSchema>;

/** Parse one skip-log JSONL line; returns null for blank/malformed lines (logged by the caller). */
export function parseSkipLogLine(line: string): ExtractionSkipRecord | null {
  if (!line.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const record = SkipRecordSchema.safeParse(parsed);
  return record.success ? record.data : null;
}

/** One successfully recovered turn, paired with the skip record it satisfies. */
export interface RecoveredSkipTurn {
  record: ExtractionSkipRecord;
  turn: ReplayTurn;
}

/**
 * Ledger identity for one record: fingerprint PLUS principal/namespace pins
 * PLUS scope-profile id. Dedupe, completion markers and the CLI's pending
 * filter must all use THIS — a content-only key lets one principal's
 * completion drop another principal's identical pending record, and a
 * pin-only key lets one profile's marker clear another profile's record at
 * the same namespace (review).
 */
export function replayRecordKey(
  r: Pick<ExtractionSkipRecord, "contentFingerprint" | "principalOverride" | "writeNamespace" | "scopeProfileIdentity">
): string {
  return `${r.contentFingerprint ?? ""}\u0000${r.principalOverride ?? ""}\u0000${r.writeNamespace ?? ""}\u0000${r.scopeProfileIdentity?.profileId ?? ""}`;
}

/** One UTC day earlier, for sibling transcript-day lookups. */
function previousDayPath(transcriptPath: string): string {
  const m = transcriptPath.match(/(\d{4}-\d{2}-\d{2})\.jsonl$/);
  if (!m) return transcriptPath;
  const day = new Date(`${m[1]}T00:00:00Z`);
  // A damaged record (e.g. 2026-13-01) must not abort the whole replay:
  // keep the original path and let normal recovery report it unresolved.
  if (Number.isNaN(day.getTime())) return transcriptPath;
  day.setUTCDate(day.getUTCDate() - 1);
  return transcriptPath.replace(/(\d{4}-\d{2}-\d{2})\.jsonl$/, `${day.toISOString().slice(0, 10)}.jsonl`);
}

/**
 * Recover skipped turns by re-reading their transcript files. Matching uses
 * the transcript line's OWN dedupe identity — sha256(sessionKey\0role\0content,
 * the same digest ObserveTranscriptPersister writes) recorded in the skip log
 * as `contentFingerprint` — because transcript entries are stamped with the
 * persister's append time under the namespace-scoped session key, never the
 * capture timestamp. Records without a fingerprint (or whose transcript line
 * is gone) come back `unresolved` — the caller reports those rather than
 * silently dropping them, and each recovered turn keeps its record so
 * namespace/principal pins survive filtering.
 */
export async function recoverSkippedTurns(records: readonly ExtractionSkipRecord[]): Promise<{
  recovered: RecoveredSkipTurn[];
  unresolved: ExtractionSkipRecord[];
  alreadyReplayed: ExtractionSkipRecord[];
}> {
  const transcriptCache = new Map<string, TranscriptLine[]>();
  // Identity for dedupe and completion markers is fingerprint PLUS pins: two
  // principals (or namespaces) can send identical content, and one principal's
  // marker must never clear the other's record (review: content-only keys
  // silently dropped the second principal's recovery).
  const seenKeys = new Set<string>();
  const replayedKeys = new Set(
    records.filter((r) => r.reason === "replayed" && r.contentFingerprint !== undefined).map(replayRecordKey)
  );
  const recovered: RecoveredSkipTurn[] = [];
  const unresolved: ExtractionSkipRecord[] = [];
  const alreadyReplayed: ExtractionSkipRecord[] = [];

  for (const record of records) {
    if (record.contentFingerprint === undefined) {
      unresolved.push(record);
      continue;
    }
    // A ledger marker (or an identical record) marked replayed: the retry
    // must not re-extract the turn. Keys carry the pins, so the marker only
    // clears records from the same principal/namespace.
    if (record.reason === "replayed" || replayedKeys.has(replayRecordKey(record))) {
      alreadyReplayed.push(record);
      continue;
    }
    if (record.transcriptPath === undefined) {
      unresolved.push(record);
      continue;
    }
    // The transcript dedupes identical (session, role, content) appends, so
    // one line can stand for several logged records — replay it once per
    // identity. The key is consumed only on SUCCESS: a record that fails to
    // resolve must not suppress a genuine twin.
    if (seenKeys.has(replayRecordKey(record))) continue;
    // The transcript store rotates by APPEND date and the skip log is
    // written later, so a record written just after UTC midnight can name
    // the new day while the line landed in the previous day's file — try
    // the recorded day first, then the day before (review).
    const loadLines = async (candidate: string): Promise<TranscriptLine[]> => {
      const cached = transcriptCache.get(candidate);
      if (cached !== undefined) return cached;
      let loaded: TranscriptLine[] = [];
      try {
        const raw = await readFile(candidate, "utf-8");
        loaded = raw
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .flatMap((line) => {
            // One malformed line (e.g. a partial trailing append) must not
            // blank the whole file — skip just that entry.
            let parsedValue: unknown;
            try {
              parsedValue = JSON.parse(line);
            } catch {
              return [];
            }
            const parsed = TranscriptLineSchema.safeParse(parsedValue);
            return parsed.success ? [parsed.data] : [];
          });
      } catch {
        loaded = [];
      }
      transcriptCache.set(candidate, loaded);
      return loaded;
    };
    let match: TranscriptLine | undefined;
    for (const candidate of [record.transcriptPath, previousDayPath(record.transcriptPath)]) {
      const lines = await loadLines(candidate);
      match = lines.find(
        (line) =>
          line.sessionKey !== undefined &&
          line.role !== undefined &&
          line.content !== undefined &&
          observeTranscriptFingerprint(line.sessionKey, line.role, line.content) === record.contentFingerprint
      );
      if (match !== undefined) break;
    }
    if (
      match === undefined ||
      match.sessionKey === undefined ||
      match.role === undefined ||
      match.content === undefined
    ) {
      unresolved.push(record);
      continue;
    }
    seenKeys.add(replayRecordKey(record));
    // SAFETY: the ledger refine validated oversize records carry these exact
    // identity fields; the assertion only restates that guarantee for TS.
    const identity = record as {
      sessionKey: string;
      timestamp: string;
      role: string;
      charLength: number;
      transcriptPath: string;
    };
    const turn: ReplayTurn = {
      source: "openclaw",
      role: record.role === "user" ? "user" : "assistant",
      content: match.content,
      timestamp: identity.timestamp,
      sessionKey: identity.sessionKey,
      sourceValidAt: identity.timestamp,
      // Re-authorize against CURRENT policy on re-ingestion — WITHOUT the
      // live-buffer intersection (the turn was deliberately excluded from
      // admission; an empty intersection settles as already_drained and
      // would mark an unextracted turn complete — review).
      replayCapture: true,
    };
    // The replay CLI re-passes this pin as the queue's writeNamespaceOverride;
    // carrying it on the turn lets the re-authorization see the pinned
    // destination it must re-check (review).
    if (record.writeNamespace !== undefined) turn.writeNamespaceOverride = record.writeNamespace;
    // Connector provenance must survive recovery: classifyExtractionOrigin
    // and the authority fence key off it, and a dropped connector would
    // reclassify a connector turn as trusted user content (review P1).
    if (record.sourceConnector !== undefined) turn.sourceConnector = record.sourceConnector;
    // Capture-time coding context + scope-profile identity: replay
    // re-resolves scope policy with the original binding and refuses a
    // revoked profile or layer (review).
    if (record.codingContext !== undefined) turn.codingContext = record.codingContext;
    if (record.scopeProfileIdentity !== undefined) turn.scopeProfileIdentity = record.scopeProfileIdentity;
    recovered.push({
      record,
      turn,
    });
  }

  return { recovered, unresolved, alreadyReplayed };
}

/** Default skip-log location for a memory dir + date (UTC day the turn was captured). */
export function skipLogDirFor(memoryDir: string): string {
  return path.join(memoryDir, "state", "extraction-skipped");
}

/** One replay completion: the record identity plus the pins it was replayed under. */
export interface ReplayCompletionEntry {
  fingerprint: string;
  principalOverride?: string;
  writeNamespace?: string;
  /** Recorded scope-profile identity: markers are profile-scoped (review). */
  scopeProfileIdentity?: {
    profileId: string;
    writeLayer: string;
    writeNamespace: string;
  };
}

/** One ledger completion marker line (parsed back by SkipRecordSchema). */
interface ReplayCompletionMarker {
  reason: "replayed";
  contentFingerprint: string;
  principalOverride?: string;
  writeNamespace?: string;
  scopeProfileIdentity?: {
    profileId: string;
    writeLayer: string;
    writeNamespace: string;
  };
  completedAt: string;
}

export async function appendReplayCompletions(
  logPath: string,
  entries: readonly ReplayCompletionEntry[]
): Promise<string> {
  const skippedAt = new Date().toISOString();
  const lines = entries.map((entry) => {
    const marker: ReplayCompletionMarker = {
      reason: "replayed",
      contentFingerprint: entry.fingerprint,
      completedAt: skippedAt,
    };
    // Pins ride along so a marker only clears records replayed under the
    // same principal/namespace/PROFILE (review: content-only markers cleared
    // a second principal's identical pending record).
    if (entry.principalOverride !== undefined) marker.principalOverride = entry.principalOverride;
    if (entry.writeNamespace !== undefined) marker.writeNamespace = entry.writeNamespace;
    if (entry.scopeProfileIdentity !== undefined) marker.scopeProfileIdentity = entry.scopeProfileIdentity;
    return JSON.stringify(marker);
  });
  if (lines.length === 0) return logPath;
  // One appendFile per completion batch: the markers land whole, and a crash
  // mid-append can only lose a marker (a safe re-extract), never corrupt a
  // prior line.
  await appendFile(logPath, `${lines.join("\n")}\n`, "utf-8");
  return logPath;
}
