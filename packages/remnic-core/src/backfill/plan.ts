/**
 * Backfill planning: decide which sessions and which turns still need to reach
 * Remnic, without reading or writing any memory.
 *
 * Every turn gets a short fingerprint (16 hex characters of a SHA-256 over
 * `role + "\n" + text` — never the text itself). A turn whose fingerprint is
 * already in the state is skipped, so re-running a backfill after a partial
 * import, or re-reading a log that repeats an earlier turn, never double-sends.
 */

import { createHash } from "node:crypto";

import { RESERVED_PROTO_KEYS } from "../access-errors.js";
import type {
  BackfillPlan,
  BackfillSession,
  BackfillSessionPlan,
  BackfillSkippedSession,
  BackfillState,
  BackfillTurn,
} from "./types.js";

export function turnFingerprint(turn: BackfillTurn): string {
  return createHash("sha256")
    .update(`${turn.role}\n${turn.text}`)
    .digest("hex")
    .slice(0, 16);
}

export interface PlanBackfillOptions {
  /** Maximum number of sessions to plan for this run (resumable via re-run). */
  limit?: number;
  /** Only sessions started on or after this instant (ISO-8601 or epoch-parseable). */
  since?: string;
  /** Only sessions started before this instant — e.g. the provider-switch date. */
  until?: string;
  /**
   * Re-include sessions the live-lane watermark would skip. The watermark
   * assumes sessions started after the first import were captured live; on a
   * store without continuous live ingestion (or when replaying a copied log
   * with --dir) that assumption fails, so this opt-out exists.
   */
  includeLiveSessions?: boolean;
}

function parseInstant(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : ms;
}

export function planBackfill(
  sessions: readonly BackfillSession[],
  state: BackfillState,
  options: PlanBackfillOptions = {},
): BackfillPlan {
  const sent = new Set(state.turnFingerprints);
  const planned: BackfillSessionPlan[] = [];
  const skippedSessions: BackfillSkippedSession[] = [];
  let turnsPlanned = 0;
  let turnsSkipped = 0;
  const limit = options.limit;
  const sinceMs = parseInstant(options.since);
  const untilMs = parseInstant(options.until);
  // Live-lane watermark (transferred from hermes-backfill): sessions that
  // started after the first import into this store ran with Remnic already
  // active — a live ingest lane already saw them, so replaying them would
  // double-send. `firstImportAt` is recorded by the replay on its first run.
  const liveSinceMs =
    options.includeLiveSessions === true ? undefined : parseInstant(state.firstImportAt);

  const skip = (session: BackfillSession, reason: BackfillSkippedSession["reason"]): void => {
    skippedSessions.push({
      source: session.source,
      sessionId: session.sessionId,
      path: session.path,
      reason,
    });
  };

  for (const session of sessions) {
    const startedMs = parseInstant(session.startedAt);
    if (
      startedMs !== undefined &&
      ((sinceMs !== undefined && startedMs < sinceMs) ||
        (untilMs !== undefined && startedMs >= untilMs))
    ) {
      skip(session, "date-window");
      continue;
    }
    if (session.sourceKind !== undefined && session.sourceKind === "sidechain") {
      skip(session, "system-source");
      continue;
    }
    if (RESERVED_PROTO_KEYS.includes(session.sessionId)) {
      skip(session, "reserved-session-id");
      continue;
    }
    const importedForSource = state.importedSessions[session.source];
    if (
      importedForSource !== undefined &&
      Object.hasOwn(importedForSource, session.sessionId)
    ) {
      skip(session, "already-imported");
      continue;
    }
    if (liveSinceMs !== undefined && startedMs !== undefined && startedMs >= liveSinceMs) {
      skip(session, "seen-live");
      continue;
    }
    if (session.turns.length === 0) {
      skip(session, "no-replayable-turns");
      continue;
    }
    if (limit !== undefined && planned.length >= limit) {
      skip(session, "limit-reached");
      continue;
    }
    const newTurns: BackfillTurn[] = [];
    let skippedHere = 0;
    for (const turn of session.turns) {
      const fingerprint = turnFingerprint(turn);
      if (sent.has(fingerprint)) {
        skippedHere += 1;
        continue;
      }
      sent.add(fingerprint);
      newTurns.push(turn);
    }
    if (newTurns.length === 0) {
      skip(session, "all-turns-already-sent");
      turnsSkipped += skippedHere;
      continue;
    }
    const planSession: BackfillSessionPlan = {
      source: session.source,
      sessionId: session.sessionId,
      path: session.path,
      turns: newTurns,
      skippedTurns: skippedHere,
    };
    if (session.startedAt !== undefined) planSession.startedAt = session.startedAt;
    planned.push(planSession);
    turnsPlanned += newTurns.length;
    turnsSkipped += skippedHere;
  }

  return {
    sessions: planned,
    skippedSessions,
    totals: {
      sessionsScanned: sessions.length,
      sessionsPlanned: planned.length,
      sessionsSkipped: skippedSessions.length,
      turnsPlanned,
      turnsSkipped,
    },
  };
}
