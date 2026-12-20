/**
 * Backfill replay: walk a plan, hand each session's turns to Remnic's
 * bulk-import ingest path, and record the session as imported only after the
 * ingest call resolved.
 *
 * State is persisted after every session, so a run interrupted partway through
 * resumes where it stopped on the next invocation.
 */

import type { ImportTurn, ImportTurnProvenance } from "../bulk-import/types.js";
import { turnFingerprint } from "./plan.js";
import type { BackfillPlan, BackfillSessionPlan, BackfillState } from "./types.js";

export interface BackfillReplayDeps {
  /** Dispatches one session's turns into Remnic (orchestrator.ingestBulkImportBatch). */
  ingest: (turns: ImportTurn[]) => Promise<void>;
  state: BackfillState;
  /** Persists the mutated state after each imported session. */
  persist: (state: BackfillState) => Promise<void>;
  now: () => Date;
}

export interface BackfillReplayFailure {
  source: string;
  sessionId: string;
  error: string;
}

export interface BackfillReplayReport {
  sessionsImported: number;
  turnsImported: number;
  sessionsFailed: number;
  failures: BackfillReplayFailure[];
}

export const BACKFILL_SOURCE_LABEL_PREFIX = "backfill-";

export function buildBackfillImportTurns(
  session: BackfillSessionPlan,
  nowIso: string,
): ImportTurn[] {
  const sourceLabel = `${BACKFILL_SOURCE_LABEL_PREFIX}${session.source}`;
  return session.turns.map((turn) => {
    const importProvenance: ImportTurnProvenance = {
      sourceLabel,
      sourceId: `${session.source}:${session.sessionId}`,
      importedFromPath: session.path,
      importedAt: nowIso,
      metadata: {
        kind: "session_history_backfill",
        source: session.source,
        sessionId: session.sessionId,
      },
    };
    return {
      role: turn.role,
      content: turn.text,
      timestamp: turn.timestamp ?? session.startedAt ?? nowIso,
      participantName: `backfill:${session.source}`,
      sourceConnector: sourceLabel,
      originRole: turn.role,
      importProvenance,
      // Stable per-turn fingerprint lets bulk ingestion key its batch session
      // deterministically and skip already-extracted turns on a retry (e.g.
      // after a crash between a successful ingest and the state write).
      turnFingerprint: turnFingerprint(turn),
      persistProcessedFingerprint: true,
    };
  });
}

export async function executeBackfillPlan(
  plan: BackfillPlan,
  deps: BackfillReplayDeps,
): Promise<BackfillReplayReport> {
  const report: BackfillReplayReport = {
    sessionsImported: 0,
    turnsImported: 0,
    sessionsFailed: 0,
    failures: [],
  };
  for (const session of plan.sessions) {
    const nowIso = deps.now().toISOString();
    try {
      await deps.ingest(buildBackfillImportTurns(session, nowIso));
    } catch (error) {
      report.failures.push({
        source: session.source,
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      report.sessionsFailed += 1;
      // Stop on the first failure: state stays truthful about what was sent,
      // and the next run resumes from this session.
      break;
    }
    const sourceBucket = deps.state.importedSessions[session.source] ?? {};
    // Object.defineProperty creates an own data property even for a reserved
    // name, so a session id of `__proto__` can never invoke the prototype
    // setter (js/prototype-polluting-assignment); the planner already skips
    // reserved ids before they reach the replay.
    Object.defineProperty(sourceBucket, session.sessionId, {
      value: nowIso,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    deps.state.importedSessions[session.source] = sourceBucket;
    for (const turn of session.turns) {
      deps.state.turnFingerprints.push(turnFingerprint(turn));
    }
    if (deps.state.firstImportAt === undefined) deps.state.firstImportAt = nowIso;
    report.sessionsImported += 1;
    report.turnsImported += session.turns.length;
    await deps.persist(deps.state);
  }
  return report;
}
