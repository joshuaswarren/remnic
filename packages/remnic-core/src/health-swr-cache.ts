/**
 * Stale-while-revalidate cache for the slow probes behind `/health`.
 *
 * The first call for a key waits for the probe. Every later call returns the
 * last value immediately; once it is older than the TTL, one background refresh
 * is started. A failed or hung refresh drops the entry, so the next call waits
 * again and sees the failure instead of an old success.
 */

import { log } from "./logger.js";

export const HEALTH_CACHE_TTL_MS = 30_000;
/** Longer than the sum of the QMD health probe timeouts (2 s + 2 s + 5 s). */
const HEALTH_REFRESH_TIMEOUT_MS = 60_000;

export class HealthSwrCache<T> {
  private readonly entries = new Map<string, { value: T; atMs: number }>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(
    private readonly options: { ttlMs?: number; refreshTimeoutMs?: number; clock?: () => number } = {},
  ) {}

  get(key: string, compute: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    const now = (this.options.clock ?? Date.now)();
    if (cached && now - cached.atMs < (this.options.ttlMs ?? HEALTH_CACHE_TTL_MS)) {
      return Promise.resolve(cached.value);
    }
    const refresh = this.inFlight.get(key) ?? this.refresh(key, compute);
    if (!cached) return refresh;
    refresh.catch((error: Error) => log.debug(`health refresh failed for ${key}: ${error.message}`));
    return Promise.resolve(cached.value);
  }

  private refresh(key: string, compute: () => Promise<T>): Promise<T> {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error(`health probe ${key} timed out`)),
      this.options.refreshTimeoutMs ?? HEALTH_REFRESH_TIMEOUT_MS,
    );
    timer.unref?.();
    const run = async (): Promise<T> => {
      try {
        // Deferred so a synchronous throw cannot settle this run before it is registered.
        const value = await Promise.race([Promise.resolve().then(compute), timeout.promise]);
        this.entries.set(key, { value, atMs: (this.options.clock ?? Date.now)() });
        return value;
      } catch (error) {
        this.entries.delete(key);
        throw error;
      } finally {
        clearTimeout(timer);
        this.inFlight.delete(key);
      }
    };
    const pending = run();
    this.inFlight.set(key, pending);
    return pending;
  }
}
