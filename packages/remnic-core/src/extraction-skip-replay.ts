/**
 * COS-825: read back the durable extraction-skip replay log and recover the
 * skipped turns from the transcript store.
 *
 * The skip log records WHERE each excluded turn lives (transcript path) but
 * not its content — transcript storage stays the single durable copy. This
 * module re-pairs log entries with their transcript lines so a replay runner
 * can re-ingest them through the immediate replay path (which bypasses the
 * oversize skip). Recovery matches on sessionKey + timestamp + role +
 * content length — four independent fields, so a wrong line cannot silently
 * match.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { observeTranscriptFingerprint } from "./access-observe-transcript.js";
import type { ReplayTurn } from "./replay/types.js";

/**
 * One line of `state/extraction-skipped/YYYY-MM-DD.jsonl` (writer:
 * extraction-oversize-skip.ts). The five fields the recovery needs are
 * required; the writer's forensic extras stay optional so older logs parse.
 */
const SkipRecordSchema = z.object({
  sessionKey: z.string(),
  turnIndex: z.number(),
  timestamp: z.string(),
  role: z.string(),
  charLength: z.number(),
  transcriptPath: z.string(),
  bufferPath: z.string().optional(),
  skippedAt: z.string().optional(),
  reason: z.string().optional(),
  oversizeMaxChars: z.number().optional(),
  writeNamespace: z.string().optional(),
  principalOverride: z.string().optional(),
  transcriptSessionKey: z.string().optional(),
  contentFingerprint: z.string().optional(),
});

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
export async function recoverSkippedTurns(
  records: readonly ExtractionSkipRecord[],
): Promise<{ recovered: RecoveredSkipTurn[]; unresolved: ExtractionSkipRecord[] }> {
  const transcriptCache = new Map<string, TranscriptLine[]>();
  const seenFingerprints = new Set<string>();
  const recovered: RecoveredSkipTurn[] = [];
  const unresolved: ExtractionSkipRecord[] = [];

  for (const record of records) {
    if (record.contentFingerprint === undefined) {
      unresolved.push(record);
      continue;
    }
    // The transcript dedupes identical (session, role, content) appends, so
    // one line can stand for several logged records — replay it once. The
    // fingerprint is consumed only on SUCCESS: a record that fails to resolve
    // must not suppress a genuine twin.
    if (seenFingerprints.has(record.contentFingerprint)) continue;
    let lines = transcriptCache.get(record.transcriptPath);
    if (lines === undefined) {
      try {
        const raw = await readFile(record.transcriptPath, "utf-8");
        lines = raw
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
        lines = [];
      }
      transcriptCache.set(record.transcriptPath, lines);
    }
    const match = lines.find(
      (line) =>
        line.sessionKey !== undefined &&
        line.role !== undefined &&
        line.content !== undefined &&
        observeTranscriptFingerprint(line.sessionKey, line.role, line.content) === record.contentFingerprint,
    );
    if (match === undefined || match.sessionKey === undefined || match.role === undefined || match.content === undefined) {
      unresolved.push(record);
      continue;
    }
    seenFingerprints.add(record.contentFingerprint);
    recovered.push({
      record,
      turn: {
        source: "openclaw",
        role: record.role === "user" ? "user" : "assistant",
        content: match.content,
        timestamp: record.timestamp,
        sessionKey: record.sessionKey,
        sourceValidAt: record.timestamp,
      },
    });
  }

  return { recovered, unresolved };
}

/** Default skip-log location for a memory dir + date (UTC day the turn was captured). */
export function skipLogDirFor(memoryDir: string): string {
  return path.join(memoryDir, "state", "extraction-skipped");
}
