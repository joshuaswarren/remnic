import type { TranscriptEntry } from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_MAX_GLOBAL_ENTRIES = 10_000;
const DEFAULT_MAX_SESSION_ENTRIES = 2_000;
const DEFAULT_MAX_SESSION_RINGS = 256;
export const RECENT_RING_HYDRATION_HOURS = 72;
/** Cold-window fallback budget: daily partitions visited per ring-miss read. */
export const DEFAULT_COLD_WINDOW_MAX_FILES = 64;

interface RingRecord {
  entry: TranscriptEntry;
  raw: string;
  timestampMs: number;
}

interface RingOptions {
  maxGlobalEntries?: number;
  maxSessionEntries?: number;
  maxSessionRings?: number;
}

/**
 * Process-local recent transcript ring. The global ring answers unkeyed
 * recalls (the directory-walk hot path); the per-session rings answer scoped
 * recalls without touching the transcript tree.
 *
 * Coverage is deliberately fail-closed: if a query reaches before the boot
 * hydration window, or an evicted record could have fallen inside the window,
 * `read` returns null and the caller uses the exact disk path. Appends update
 * both rings after the durable JSONL write succeeds.
 *
 * Single-writer assumption: the ring is process-local and updated only by
 * TranscriptManager.append. If another process writes transcript JSONL for the
 * same memoryDir, that writer must call TranscriptManager.resetRecentRing() (or
 * use an isolated memoryDir) so this process does not serve stale ring data.
 */
export class RecentTranscriptRing {
  private readonly maxGlobalEntries: number;
  private readonly maxSessionEntries: number;
  private readonly maxSessionRings: number;
  private global: RingRecord[] = [];
  private sessions = new Map<string, RingRecord[]>();
  private sessionCoverageStartMs = new Map<string, number>();
  private evictedSessionKeys = new Set<string>();
  private globalEvictedMaxMs = -Infinity;
  private sessionEvictedMaxMs = new Map<string, number>();
  private coverageStartMs = -Infinity;
  private hydrated = false;
  private hydratedEntryCount = 0;
  private hydrating = false;
  private pendingRecords: RingRecord[] = [];

  constructor(options: RingOptions = {}) {
    this.maxGlobalEntries = options.maxGlobalEntries ?? DEFAULT_MAX_GLOBAL_ENTRIES;
    this.maxSessionEntries = options.maxSessionEntries ?? DEFAULT_MAX_SESSION_ENTRIES;
    this.maxSessionRings = options.maxSessionRings ?? DEFAULT_MAX_SESSION_RINGS;
    if (!Number.isInteger(this.maxGlobalEntries) || this.maxGlobalEntries < 1) {
      throw new RangeError("maxGlobalEntries must be a positive integer");
    }
    if (!Number.isInteger(this.maxSessionEntries) || this.maxSessionEntries < 1) {
      throw new RangeError("maxSessionEntries must be a positive integer");
    }
    if (!Number.isInteger(this.maxSessionRings) || this.maxSessionRings < 1) {
      throw new RangeError("maxSessionRings must be a positive integer");
    }
  }

  beginHydration(): void {
    this.hydrating = true;
    this.pendingRecords = [];
  }

  hydrate(entries: TranscriptEntry[], coverageStartMs: number, rawByEntry?: WeakMap<TranscriptEntry, string>): void {
    const pending = this.pendingRecords;
    this.hydrating = false;
    this.clear();
    this.coverageStartMs = coverageStartMs;
    this.hydrated = true;
    const loadedRaw = new Set<string>();
    const records: RingRecord[] = [];
    for (const entry of entries) {
      const record = this.makeRecord(entry, rawByEntry?.get(entry));
      if (!record) continue;
      records.push(record);
      loadedRaw.add(record.raw);
    }
    for (const record of records) this.storeRecord(record);
    for (const key of this.sessions.keys()) this.sessionCoverageStartMs.set(key, coverageStartMs);
    this.hydratedEntryCount = this.global.length;
    for (const record of pending) {
      if (!loadedRaw.has(record.raw)) this.storeRecord(record);
    }
  }

  /**
   * Forget one session's turns without dropping the whole ring. A session
   * reset rewrites or removes the session's transcript JSONL on disk, so the
   * records it left in this process are no longer ground truth: serving them
   * would leak pre-reset turns into every later recall (see
   * clearBenchTranscriptSession). The session's records are removed from both
   * rings — global reads after the reset must not return deleted turns — and
   * the session joins `evictedSessionKeys` so scoped reads fall back to disk.
   * A later append recreates the session ring with coverage starting at that
   * new record, so pre-reset windows keep answering from disk.
   */
  forgetSession(sessionKey: string): void {
    if (!sessionKey) return;
    const sessionRing = this.sessions.get(sessionKey);
    if (sessionRing === undefined && !this.global.some((record) => record.entry.sessionKey === sessionKey)
      && !this.pendingRecords.some((record) => record.entry.sessionKey === sessionKey)) {
      return;
    }
    if (sessionRing !== undefined) {
      this.sessions.delete(sessionKey);
      this.sessionCoverageStartMs.delete(sessionKey);
      this.sessionEvictedMaxMs.delete(sessionKey);
    }
    const globalBefore = this.global.length;
    this.global = this.global.filter((record) => record.entry.sessionKey !== sessionKey);
    this.pendingRecords = this.pendingRecords.filter((record) => record.entry.sessionKey !== sessionKey);
    this.hydratedEntryCount = Math.max(0, this.hydratedEntryCount - (globalBefore - this.global.length));
    this.evictedSessionKeys.add(sessionKey);
  }

  clear(): void {
    this.global = [];
    this.sessions.clear();
    this.sessionCoverageStartMs.clear();
    this.evictedSessionKeys.clear();
    this.globalEvictedMaxMs = -Infinity;
    this.sessionEvictedMaxMs.clear();
    this.coverageStartMs = -Infinity;
    this.hydrated = false;
    this.hydratedEntryCount = 0;
    this.hydrating = false;
    this.pendingRecords = [];
  }

  record(entry: TranscriptEntry, rawLine?: string): void {
    const record = this.makeRecord(entry, rawLine);
    if (!record) return;
    if (this.hydrating) {
      this.pendingRecords.push(record);
      return;
    }
    this.storeRecord(record);
  }

  /**
   * Return the exact `readRecent` result from memory, or null when the ring
   * cannot prove it covers the full requested window.
   */
  read(startMs: number, endMs: number, sessionKey?: string, maxEntries?: number): TranscriptEntry[] | null {
    if (!this.hydrated || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    if (startMs < this.coverageStartMs) return null;
    if (sessionKey && this.evictedSessionKeys.has(sessionKey)) return null;

    const records = sessionKey ? this.sessions.get(sessionKey) : this.global;
    if (!records || records.length === 0) return null;
    if (sessionKey) {
      const coverageStart = this.sessionCoverageStartMs.get(sessionKey);
      if (coverageStart === undefined || startMs < coverageStart) return null;
      if ((this.sessionEvictedMaxMs.get(sessionKey) ?? Number.NEGATIVE_INFINITY) >= startMs) return null;
    } else if (this.globalEvictedMaxMs >= startMs) {
      return null;
    }

    const seen = sessionKey ? new Set<string>() : undefined;
    const matched: RingRecord[] = [];
    let timestampOrdered = true;
    let previousTimestamp = Number.NEGATIVE_INFINITY;
    for (const record of records) {
      if (record.timestampMs < startMs || record.timestampMs >= endMs) continue;
      if (sessionKey && record.entry.sessionKey !== sessionKey) continue;
      if (seen) {
        if (seen.has(record.raw)) continue;
        seen.add(record.raw);
      }
      if (record.timestampMs < previousTimestamp) timestampOrdered = false;
      previousTimestamp = record.timestampMs;
      matched.push(record);
    }
    if (!timestampOrdered) matched.sort((a, b) => a.timestampMs - b.timestampMs);
    let entries = matched.map((record) => record.entry);
    if (!sessionKey && maxEntries !== undefined && Number.isInteger(maxEntries) && maxEntries >= 1) {
      entries = entries.slice(-maxEntries);
    }
    return entries;
  }

  private makeRecord(entry: TranscriptEntry, rawLine?: string): RingRecord | null {
    const timestampMs = new Date(entry.timestamp).getTime();
    if (!Number.isFinite(timestampMs)) return null;
    return { entry, raw: rawLine ?? JSON.stringify(entry), timestampMs };
  }

  private storeRecord(record: RingRecord): void {
    this.push(this.global, record, this.maxGlobalEntries, (evicted) => {
      if (evicted.timestampMs > this.globalEvictedMaxMs) this.globalEvictedMaxMs = evicted.timestampMs;
    });
    const sessionKey = record.entry.sessionKey;
    if (!sessionKey) return;
    let sessionRing = this.sessions.get(sessionKey);
    if (!sessionRing) {
      if (this.sessions.size >= this.maxSessionRings) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) {
          this.sessions.delete(oldest);
          this.sessionCoverageStartMs.delete(oldest);
          this.sessionEvictedMaxMs.delete(oldest);
          this.evictedSessionKeys.add(oldest);
          while (this.evictedSessionKeys.size > this.maxSessionRings * 4) {
            const first = this.evictedSessionKeys.values().next().value;
            if (first === undefined) break;
            this.evictedSessionKeys.delete(first);
          }
        }
      }
      sessionRing = [];
      this.sessions.set(sessionKey, sessionRing);
      const wasEvicted = this.evictedSessionKeys.delete(sessionKey);
      this.sessionCoverageStartMs.set(sessionKey, wasEvicted ? record.timestampMs : this.coverageStartMs);
    }
    this.push(sessionRing, record, this.maxSessionEntries, (evicted) => {
      const previous = this.sessionEvictedMaxMs.get(sessionKey) ?? Number.NEGATIVE_INFINITY;
      if (evicted.timestampMs > previous) this.sessionEvictedMaxMs.set(sessionKey, evicted.timestampMs);
    });
  }

  private push(target: RingRecord[], record: RingRecord, max: number, onEvict: (record: RingRecord) => void): void {
    if (target.length >= max) {
      const evicted = target.shift();
      if (evicted) onEvict(evicted);
    }
    target.push(record);
  }
}

export interface RecentReadFallback {
  readRange: (startTime: string, endTime: string, skipFilesDatedBefore?: string) => Promise<TranscriptEntry[]>;
  readNewest: (start: Date, end: Date, limit: number) => Promise<TranscriptEntry[]>;
  readSession: (start: Date, end: Date, sessionKey: string) => Promise<TranscriptEntry[]>;
  /** Bounded cold-window read: only daily partitions overlapping the window, tail reads, capped file count. */
  readBounded?: (start: Date, end: Date, maxFiles: number) => Promise<TranscriptEntry[]>;
}

export async function hydrateRecentRing(
  ring: RecentTranscriptRing,
  readRange: (
    startTime: string,
    endTime: string,
    skipFilesDatedBefore?: string,
    onRawLine?: (entry: TranscriptEntry, rawLine: string) => void,
    onScanError?: () => void
  ) => Promise<TranscriptEntry[]>,
  now: Date = new Date()
): Promise<void> {
  const start = new Date(now.getTime() - RECENT_RING_HYDRATION_HOURS * HOUR_MS);
  const end = new Date(8_640_000_000_000_000);
  const skipBefore = new Date(start.getTime() - DAY_MS).toISOString().slice(0, 10);
  let complete = true;
  const rawByEntry = new WeakMap<TranscriptEntry, string>();
  ring.beginHydration();
  const entries = await readRange(
    start.toISOString(),
    end.toISOString(),
    skipBefore,
    (entry, rawLine) => rawByEntry.set(entry, rawLine),
    () => {
      complete = false;
    }
  ).catch(() => {
    complete = false;
    return [];
  });
  if (!complete) {
    ring.clear();
    return;
  }
  ring.hydrate(entries, start.getTime(), rawByEntry);
}

export async function readRecentViaRing(
  ring: RecentTranscriptRing,
  fallback: RecentReadFallback,
  hours: number,
  sessionKey?: string,
  maxEntries?: number,
  maxBoundedFiles: number = DEFAULT_COLD_WINDOW_MAX_FILES
): Promise<TranscriptEntry[]> {
  const now = new Date();
  const end = new Date(now.getTime() + 1);
  const start = new Date(now.getTime() - hours * HOUR_MS);
  const cached = ring.read(start.getTime(), end.getTime(), sessionKey, maxEntries);
  if (cached !== null) return cached;
  if (sessionKey) return fallback.readSession(start, end, sessionKey);
  if (maxEntries !== undefined && Number.isInteger(maxEntries) && maxEntries >= 1) {
    return fallback.readNewest(start, end, maxEntries);
  }
  // Ring miss in the cold window (first 24h after restart, or a session
  // the ring has not covered): use the bounded date-partitioned tail read
  // instead of the full-store walk, so unseen sessions stay sub-200ms.
  if (fallback.readBounded !== undefined) {
    return fallback.readBounded(start, end, maxBoundedFiles);
  }
  const skipBefore = new Date(start.getTime() - DAY_MS).toISOString().slice(0, 10);
  return fallback.readRange(start.toISOString(), end.toISOString(), skipBefore);
}
