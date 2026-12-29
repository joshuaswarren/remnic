/** Pending-extraction totals over the in-memory buffer (#2151), read by `/health`. */

import type { ExtractionBufferSnapshot } from "./extraction-liveness.js";
import type { BufferState, BufferTurn } from "./types.js";

export function summarizeBufferBacklog(state: BufferState): ExtractionBufferSnapshot {
  let bufferedSessionCount = 0;
  let pendingTurnCount = 0;
  let oldestMs = Number.POSITIVE_INFINITY;
  let oldestTurnTimestamp: string | null = null;
  const consider = (turns: BufferTurn[] | undefined): void => {
    if (!Array.isArray(turns) || turns.length === 0) return;
    bufferedSessionCount += 1;
    pendingTurnCount += turns.length;
    const first = turns[0]?.timestamp;
    const parsed = Date.parse(first ?? "");
    if (Number.isFinite(parsed) && parsed < oldestMs) {
      oldestMs = parsed;
      oldestTurnTimestamp = first ?? null;
    }
  };
  const entries = state.entries;
  if (entries) {
    // Retained turns (deferred #562) are pending too - count with active (oldest-first), like getTurns().
    for (const entry of Object.values(entries)) consider([...(entry?.retainedTurns ?? []), ...(entry?.turns ?? [])]);
  } else {
    consider(state.turns);
  }
  return { bufferedSessionCount, pendingTurnCount, oldestTurnTimestamp };
}
