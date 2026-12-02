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

import type { ReplayTurn } from "./replay/types.js";

/** One line of `state/extraction-skipped/YYYY-MM-DD.jsonl` (writer: extraction-oversize-skip.ts). */
export interface ExtractionSkipRecord {
  sessionKey: string;
  turnIndex: number;
  timestamp: string;
  role: string;
  charLength: number;
  transcriptPath: string;
  bufferPath: string;
  skippedAt: string;
  reason: string;
  oversizeMaxChars: number;
  writeNamespace?: string;
  principalOverride?: string;
}

interface TranscriptLine {
  role?: unknown;
  content?: unknown;
  timestamp?: unknown;
  sessionKey?: unknown;
}

/** Parse one skip-log JSONL line; returns null for blank/malformed lines (logged by the caller). */
export function parseSkipLogLine(line: string): ExtractionSkipRecord | null {
  if (!line.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.sessionKey !== "string" ||
    typeof record.timestamp !== "string" ||
    typeof record.role !== "string" ||
    typeof record.charLength !== "number" ||
    typeof record.transcriptPath !== "string"
  ) {
    return null;
  }
  return parsed as unknown as ExtractionSkipRecord;
}

/**
 * Recover skipped turns by re-reading their transcript files. Returns the
 * re-ingestable turns plus the records whose transcript line could not be
 * found (deleted/rotated transcript) — the caller reports those rather than
 * silently dropping them.
 */
export async function recoverSkippedTurns(
  records: readonly ExtractionSkipRecord[],
): Promise<{ turns: ReplayTurn[]; unresolved: ExtractionSkipRecord[] }> {
  const transcriptCache = new Map<string, TranscriptLine[]>();
  const turns: ReplayTurn[] = [];
  const unresolved: ExtractionSkipRecord[] = [];

  for (const record of records) {
    let lines = transcriptCache.get(record.transcriptPath);
    if (lines === undefined) {
      try {
        const raw = await readFile(record.transcriptPath, "utf-8");
        lines = raw
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .map((line) => {
            try {
              return JSON.parse(line) as TranscriptLine;
            } catch {
              return null;
            }
          })
          .filter((line): line is TranscriptLine => line !== null);
      } catch {
        lines = [];
      }
      transcriptCache.set(record.transcriptPath, lines);
    }
    const match = lines.find(
      (line) =>
        line.role === record.role &&
        line.timestamp === record.timestamp &&
        line.sessionKey === record.sessionKey &&
        typeof line.content === "string" &&
        line.content.length === record.charLength,
    );
    if (!match || typeof match.content !== "string") {
      unresolved.push(record);
      continue;
    }
    turns.push({
      source: "openclaw",
      role: record.role === "user" ? "user" : "assistant",
      content: match.content,
      timestamp: record.timestamp,
      sessionKey: record.sessionKey,
      sourceValidAt: record.timestamp,
    });
  }

  return { turns, unresolved };
}

/** Default skip-log location for a memory dir + date (UTC day the turn was captured). */
export function skipLogDirFor(memoryDir: string): string {
  return path.join(memoryDir, "state", "extraction-skipped");
}
