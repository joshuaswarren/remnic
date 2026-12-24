/** Below this many calls the nearest-rank p99 is always the slowest call. */
const MIN_CALLS_FOR_P99 = 100;

export interface LatencySummary {
  p50: number;
  p95: number;
  /** Null below 100 calls, where it could only repeat `max`. */
  p99: number | null;
  max: number;
}

/** Nearest-rank percentiles. Null without calls. */
export function summarizeLatency(values: readonly number[]): LatencySummary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = (share: number) => sorted[Math.ceil(share * sorted.length) - 1];
  return {
    p50: nearestRank(0.5),
    p95: nearestRank(0.95),
    p99: sorted.length < MIN_CALLS_FOR_P99 ? null : nearestRank(0.99),
    max: nearestRank(1),
  };
}
