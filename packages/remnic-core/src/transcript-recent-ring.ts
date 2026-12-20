import type { TranscriptEntry } from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_MAX_GLOBAL_ENTRIES = 10_000;
const DEFAULT_MAX_SESSION_ENTRIES = 2_000;
export const RECENT_RING_HYDRATION_HOURS = 72;

interface RingRecord {
  entry: TranscriptEntry;
  raw: string;
  timestampMs: number;
}

interface RingOptions {
  maxGlobalEntries?: number;
  maxSessionEntries?: number;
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
  private global: RingRecord[] = [];
  private sessions = new Map<string, RingRecord[]>();
  private globalEvictedMaxMs = Number.NEGATIVE_INFINITY;
  private sessionEvictedMaxMs = new Map<string, number>();
  private coverageStartMs = Number.NEGATIVE_INFINITY;
  private hydrated = false;
  private hydratedEntryCount = 0;

  constructor(options: RingOptions = {}) {
    this.maxGlobalEntries = options.maxGlobalEntries ?? DEFAULT_MAX_GLOBAL_ENTRIES;
    this.maxSessionEntries = options.maxSessionEntries ?? DEFAULT_MAX_SESSION_ENTRIES;
    if (!Number.isInteger(this.maxGlobalEntries) || this.maxGlobalEntries < 1) {
      throw new RangeError("maxGlobalEntries must be a positive integer");
    }
    if (!Number.isInteger(this.maxSessionEntries) || this.maxSessionEntries < 1) {
      throw new RangeError("maxSessionEntries must be a positive integer");
    }
  }

  hydrate(entries: TranscriptEntry[], coverageStartMs: number): void {
    this.clear();
    this.coverageStartMs = coverageStartMs;
    this.hydrated = true;
    for (const entry of entries) {
      this.record(entry, JSON.stringify(entry));
    }
    this.hydratedEntryCount = this.global.length;
  }

  clear(): void {
    this.global = [];
    this.sessions.clear();
    this.globalEvictedMaxMs = Number.NEGATIVE_INFINITY;
    this.sessionEvictedMaxMs.clear();
    this.coverageStartMs = Number.NEGATIVE_INFINITY;
    this.hydrated = false;
    this.hydratedEntryCount = 0;
  }

  record(entry: TranscriptEntry, rawLine?: string): void {
    const timestampMs = new Date(entry.timestamp).getTime();
    if (!Number.isFinite(timestampMs)) return;
    const record: RingRecord = {
      entry,
      raw: rawLine ?? JSON.stringify(entry),
      timestampMs,
    };
    this.push(this.global, record, this.maxGlobalEntries, (evicted) => {
      if (evicted.timestampMs > this.globalEvictedMaxMs) this.globalEvictedMaxMs = evicted.timestampMs;
    });
    if (entry.sessionKey.length > 0) {
      let sessionRing = this.sessions.get(entry.sessionKey);
      if (!sessionRing) {
        sessionRing = [];
        this.sessions.set(entry.sessionKey, sessionRing);
      }
      this.push(sessionRing, record, this.maxSessionEntries, (evicted) => {
        const previous = this.sessionEvictedMaxMs.get(entry.sessionKey) ?? Number.NEGATIVE_INFINITY;
        if (evicted.timestampMs > previous) this.sessionEvictedMaxMs.set(entry.sessionKey, evicted.timestampMs);
      });
    }
  }

  /**
   * Return the exact `readRecent` result from memory, or null when the ring
   * cannot prove it covers the full requested window.
   */
  read(startMs: number, endMs: number, sessionKey?: string, maxEntries?: number): TranscriptEntry[] | null {
    if (!this.hydrated || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    if (startMs < this.coverageStartMs) return null;

    const records = sessionKey ? this.sessions.get(sessionKey) : this.global;
    if (!records || records.length === 0) {
      return this.hydratedEntryCount > 0 ? [] : null;
    }
    if (sessionKey) {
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
}

export async function hydrateRecentRing(
  ring: RecentTranscriptRing,
  readRange: (startTime: string, endTime: string, skipFilesDatedBefore?: string) => Promise<TranscriptEntry[]>,
  now: Date = new Date()
): Promise<void> {
  const end = new Date(now.getTime() + 1);
  const start = new Date(now.getTime() - RECENT_RING_HYDRATION_HOURS * HOUR_MS);
  const skipBefore = new Date(start.getTime() - DAY_MS).toISOString().slice(0, 10);
  const entries = await readRange(start.toISOString(), end.toISOString(), skipBefore).catch(() => []);
  ring.hydrate(entries, start.getTime());
}

export async function readRecentViaRing(
  ring: RecentTranscriptRing,
  fallback: RecentReadFallback,
  hours: number,
  sessionKey?: string,
  maxEntries?: number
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
  const skipBefore = new Date(start.getTime() - DAY_MS).toISOString().slice(0, 10);
  return fallback.readRange(start.toISOString(), end.toISOString(), skipBefore);
}
