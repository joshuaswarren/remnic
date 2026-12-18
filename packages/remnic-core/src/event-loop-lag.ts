/**
 * Event-loop lag monitor (issue #14083 follow-up).
 *
 * Uses `monitorEventLoopDelay` so stalls that begin between timer samples are
 * still attributed to the window. Pair warn lines with surrounding daemon
 * activity when triaging — the histogram does not identify a culprit.
 */

import { monitorEventLoopDelay } from "node:perf_hooks";

import { isLoggerInitialized, log } from "./logger.js";

export interface EventLoopLagMonitorOptions {
  /** Sample interval in ms. Defaults to 1000. */
  intervalMs?: number;
  /**
   * Emit a warn line when the window's max delay exceeds this many ms.
   * Defaults to 1000 (any second-plus stall is worth a timestamp).
   */
  thresholdMs?: number;
  /** Called for every window whose max delay exceeds the threshold. */
  onLag?: (lagMs: number) => void;
  /** Injectable lag reader (resets the underlying histogram). Used in tests. */
  readMaxLagMs?: () => number;
}

function emitLagWarn(message: string): void {
  if (isLoggerInitialized()) {
    log.warn(message);
    return;
  }
  console.warn(`${new Date().toISOString()} remnic: ${message}`);
}

/**
 * Start sampling. Returns a stop function (clears the unref'd timer, so it
 * never holds the process open — rule 47). Re-entrant safe: each call gets
 * its own histogram + timer.
 */
export function startEventLoopLagMonitor(options: EventLoopLagMonitorOptions = {}): () => void {
  const intervalMs = options.intervalMs ?? 1000;
  const thresholdMs = options.thresholdMs ?? 1000;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`event-loop lag monitor: intervalMs must be > 0 (got ${options.intervalMs})`);
  }
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) {
    throw new Error(`event-loop lag monitor: thresholdMs must be > 0 (got ${options.thresholdMs})`);
  }

  let readMaxLagMs = options.readMaxLagMs;
  let stopHistogram = () => {};
  if (!readMaxLagMs) {
    const histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
    stopHistogram = () => histogram.disable();
    readMaxLagMs = () => {
      const maxMs = histogram.max / 1e6;
      histogram.reset();
      return maxMs;
    };
  }

  const timer = setInterval(() => {
    const lagMs = readMaxLagMs();
    if (lagMs >= thresholdMs) options.onLag?.(lagMs);
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    stopHistogram();
  };
}

/** Default warn-on-second-plus-stall monitor wired from EngramAccessHttpServer. */
export function startEngramAccessHttpLagMonitor(): () => void {
  return startEventLoopLagMonitor({
    onLag: (lagMs) => {
      emitLagWarn(`event loop lag detected: ${Math.round(lagMs)}ms max delay in sample window`);
    },
  });
}
