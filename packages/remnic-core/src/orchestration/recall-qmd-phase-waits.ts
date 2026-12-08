import { log } from "../logger.js";

/** Whole-qmd-phase duration at or above which the per-await wait line logs. */
const QMD_PHASE_SLOW_LOG_MS = 5000;

/** Milliseconds the qmd phase spent waiting on each await; 0 = never ran. */
export interface QmdPhaseWaits {
  prefilter: number;
  crossScript: number;
  probe: number;
  fetch: number;
  agents: number;
}

export function createQmdPhaseWaits(): QmdPhaseWaits {
  return { prefilter: 0, crossScript: 0, probe: 0, fetch: 0, agents: 0 };
}

/**
 * Wait on `pending` while recording how long it held the phase, including
 * when it REJECTS (e.g. the QMD fetch aborted at the enrichment deadline):
 * the elapsed time lands in a finally, so a failed await still reports the
 * wait instead of staying at 0.
 */
export async function timedQmdPhaseWait<T>(
  waits: QmdPhaseWaits,
  key: keyof QmdPhaseWaits,
  pending: Promise<T>,
): Promise<T> {
  const startMs = Date.now();
  try {
    return await pending;
  } finally {
    waits[key] = Date.now() - startMs;
  }
}

/**
 * One `log.info` line per slow (>= 5 s) qmd phase naming the await that held
 * it, keyed by the same trace id as the `recall timings [id]` line so a
 * client-side timeout can be matched to the phase's waits (nothing logs on
 * fast recalls).
 */
export function logSlowQmdPhaseWaits(
  traceId: string,
  phaseStartMs: number,
  waits: QmdPhaseWaits,
): void {
  const totalMs = Date.now() - phaseStartMs;
  if (totalMs < QMD_PHASE_SLOW_LOG_MS) return;
  log.info(
    `recall qmd-phase waits [${traceId}]: prefilter=${waits.prefilter}ms crossScript=${waits.crossScript}ms probe=${waits.probe}ms fetch=${waits.fetch}ms agents=${waits.agents}ms total=${totalMs}ms`,
  );
}
