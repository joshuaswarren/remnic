/**
 * Event-loop lag monitor (issue #14083 follow-up).
 *
 * Measures how far scheduled timers drift from their deadline — the standard
 * single-number proxy for "the loop was blocked by synchronous work". The
 * Dec 18 incident saw 115s/153s spikes while background lanes ran their
 * synchronous SQLite stretches; this monitor turns the next such incident
 * into timestamped log lines instead of an inference from recall slowness.
 *
 * Drift sampling only detects a block AFTER it ends (the timer fires late);
 * it cannot attribute the block to a culprit. Pair the warn lines with the
 * surrounding daemon activity when triaging.
 */

import { log } from "./logger.js";

export interface EventLoopLagMonitorOptions {
  /** Sample interval in ms. Defaults to 1000. */
  intervalMs?: number;
  /**
   * Emit a warn line when a sample's drift exceeds this many ms.
   * Defaults to 1000 (any second-plus stall is worth a timestamp).
   */
  thresholdMs?: number;
  /** Called for every sample above the threshold. */
  onLag?: (lagMs: number) => void;
}

/**
 * Start sampling. Returns a stop function (clears the unref'd timer, so it
 * never holds the process open — rule 47). Re-entrant safe: each call gets
 * its own timer.
 */
export function startEventLoopLagMonitor(
  options: EventLoopLagMonitorOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 1000;
  const thresholdMs = options.thresholdMs ?? 1000;
  // Non-positive values would spin setInterval(0) or fire onLag on every
  // sample (Kilo review, PR #3836) — reject rather than coerce.
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`event-loop lag monitor: intervalMs must be > 0 (got ${options.intervalMs})`);
  }
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) {
    throw new Error(`event-loop lag monitor: thresholdMs must be > 0 (got ${options.thresholdMs})`);
  }
  let expected = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - expected;
    expected = now + intervalMs;
    if (lag >= thresholdMs) options.onLag?.(lag);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Default warn-on-second-plus-stall monitor wired from EngramAccessHttpServer. */
export function startEngramAccessHttpLagMonitor(): () => void {
  return startEventLoopLagMonitor({
    onLag: (lagMs) => {
      log.warn(`event loop lag detected: ${lagMs}ms since last timer deadline`);
    },
  });
}
