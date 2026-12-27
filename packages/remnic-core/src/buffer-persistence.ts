import type { DrainedTurnSets } from "./buffer-turn-helpers.js";
import type { SpillReceipt } from "./storage/observe-overflow.js";
import type { BufferEntryState, BufferState, BufferSurpriseEvent } from "./types.js";
import type { BufferDrainClaims, BufferSessionSaveOutcome } from "./storage/buffer-drain-claims.js";

/**
 * The buffer persistence surface SmartBuffer depends on.
 *
 * `saveBufferSession` / `deleteBufferSession` are the per-session incremental
 * writes (one file per session); when a storage backend does not provide
 * them, the buffer falls back to the whole-state `saveBuffer`. Both are
 * optional in the type so a storage double only has to implement what it
 * actually supports.
 */
export interface BufferStorage {
  loadBuffer(): Promise<BufferState>;
  saveBuffer(state: BufferState): Promise<void>;
  /** Reports "handed_over" when the session is claimed by `remnic buffer drain` and the entry moved into the claim instead of a session file. Legacy doubles may return void (treated as "saved"). */
  saveBufferSession?(key: string, entry: BufferEntryState): Promise<BufferSessionSaveOutcome | void>;
  deleteBufferSession?(key: string): Promise<void>;
  /** Sync claim check for the extraction gate; omitted when the backend has no drain-claim store. */
  isBufferSessionClaimed?(key: string): boolean;
  /** File and WAL stores share the same claim store for handover and overflow. */
  bufferDrainClaims?(): Pick<BufferDrainClaims, "coversLiveEntry" | "spillObserve" | "spillReceipt">;
  /** Optional surprise-telemetry sink; older storage and test doubles omit it. */
  appendBufferSurpriseEvents?(events: BufferSurpriseEvent[]): Promise<number>;
  /** Persist observe-buffer idempotency metadata (#3368 production path). */
  saveBufferAdmissionIdempotency?(state: BufferState): Promise<void>;
}

/** What one persist pass changed beyond plain writes. */
export interface BufferPersistOutcome {
  /** Sessions whose in-memory entry moved into a drain claim: the caller must evict them (a claimed session no longer lives in this process). */
  handedOver: string[];
  /** Per session, the turns a drain extracted, kept in their original lists. */
  drainedTurns: Map<string, DrainedTurnSets>;
  /** Sessions whose rewrite this pass deferred (#3389); they stay dirty. */
  deferred: string[];
  /**
   * Milliseconds until the earliest deferred session becomes rewrite-eligible
   * (set only when `deferred` is non-empty). The caller arms a retry for this
   * delay so a deferred tail of a burst lands without needing another turn.
   */
  deferredRetryDelayMs?: number;
}

/**
 * Session files at or above this estimated serialized size get rate-limited
 * rewrites on steady-state passes (issue #3389). A single hot session grew to
 * ~44 MB and its whole-file rewrite dominated `durable-bufferMs` (~99% of
 * observe latency, worst ~10 min) while real disk utilization sat at ~2%.
 */
export const BUFFER_SESSION_DEFER_MIN_BYTES = 8 * 1024 * 1024;

/** A session past the size floor is rewritten at most once per this interval. */
export const BUFFER_SESSION_DEFER_INTERVAL_MS = 60_000;

/**
 * The admission-idempotency metadata file is rewritten at most once per this
 * interval on steady-state passes (COS-825: it is ~1.16 MB and every observe
 * marks it dirty, so under fleet load it was re-serialized ~4x/s). The keys
 * stay in memory until the coalesced write lands; the pass arms
 * deferredRetryDelayMs so the tail write happens even if observes stop, and
 * durability barriers (allowDeferral omitted/false) always write immediately.
 */
export const ADMISSION_IDEMPOTENCY_PERSIST_INTERVAL_MS = 1_000;

export interface BufferPersistOptions {
  /** Injectable clock (monotonic ms) for tests. */
  now?: () => number;
  /**
   * Steady-state passes may defer rewriting a dirty session whose estimated
   * size is at or above BUFFER_SESSION_DEFER_MIN_BYTES and whose last persist
   * was within BUFFER_SESSION_DEFER_INTERVAL_MS. Durability barriers
   * (extraction-trigger saves, explicit buffer.save / flushPendingSave,
   * shutdown flushes) omit this: they always write. Deferral never applies to
   * a session's first persist or to a drain-claimed session. Bounds match the
   * sanctioned bufferSaveDebounceMs crash-loss window: deferred turns stay in
   * memory until the next pass or a forced flush.
   */
  allowDeferral?: boolean;
  /**
   * COS-825 subset barrier: sessions in this set always write now, even on an
   * allowDeferral pass. The observe path forces exactly the sessions it
   * admitted so their turns are durable before the ack, while other dirty
   * sessions keep their rate-limited cadence.
   */
  forceKeys?: ReadonlySet<string>;
}

/** Approximate serialized size of one session file without stringifying it. */
function estimateEntryBytes(entry: BufferEntryState): number {
  // ~15% over content for JSON structure + string escaping (quotes, braces,
  // key names, escape growth); the fixed per-turn overhead covers field names
  // and metadata. Under-counting here biases against deferral — the exact
  // case the floor exists for — so the estimate errs high.
  let bytes = 256;
  for (const turn of entry.turns) bytes += Math.ceil(turn.content.length * 1.15) + 128;
  for (const turn of entry.retainedTurns ?? [])
    bytes += Math.ceil(turn.content.length * 1.15) + 128;
  return bytes;
}

/**
 * Tracks which sessions' persisted files are stale and writes only those.
 *
 * Marks are cleared only after a durable write of that session. All calls
 * happen under SmartBuffer's serialized mutation chain: one writer.
 */
export interface BufferSessionPersistenceOptions {
  /** Injectable clock (monotonic ms) for tests; defaults to performance.now(). */
  now?: () => number;
  /** Test seam: override BUFFER_SESSION_DEFER_INTERVAL_MS. */
  deferIntervalMs?: number;
  /** Test seam: override ADMISSION_IDEMPOTENCY_PERSIST_INTERVAL_MS. */
  admissionPersistIntervalMs?: number;
}

export class BufferSessionPersistence {
  private readonly dirty = new Set<string>();
  private readonly deleted = new Set<string>();
  private admissionIdempotencyDirty = false;
  /** Last successful admission-idempotency write (rate-limit bookkeeping, COS-825). */
  private lastAdmissionPersistAt?: number;
  /** Last successful session-file write per key (deferral bookkeeping, #3389). */
  private readonly lastPersistedAt = new Map<string, number>();
  private readonly clock: () => number;
  private readonly deferIntervalMs: number;
  private readonly admissionPersistIntervalMs: number;

  constructor(options: BufferSessionPersistenceOptions = {}) {
    this.clock = options.now ?? (() => performance.now());
    this.deferIntervalMs = options.deferIntervalMs ?? BUFFER_SESSION_DEFER_INTERVAL_MS;
    this.admissionPersistIntervalMs = options.admissionPersistIntervalMs ?? ADMISSION_IDEMPOTENCY_PERSIST_INTERVAL_MS;
  }

  private claimProbe = 0;

  /** Called under SmartBuffer's mutation lock, only when admission would
   * otherwise refuse. Check at most one body and rotate past misses. This
   * forgets a proven mirror, NOT a durable eviction: no delete or new save. */
  async reclaimClaimedEntry(storage: BufferStorage, state: BufferState, exclude: ReadonlySet<string>): Promise<boolean> {
    const entries = state.entries;
    if (!entries || !storage.isBufferSessionClaimed || !storage.bufferDrainClaims) return false;
    const keys = Object.keys(entries);
    for (let i = 0; i < Math.min(keys.length, 64); i++) {
      const key = keys[this.claimProbe++ % keys.length]!;
      if (key === "default" || exclude.has(key) || this.dirty.has(key) || this.deleted.has(key)) continue;
      const entry = entries[key]!;
      if (!(entry.turns.length || entry.retainedTurns?.length) || !storage.isBufferSessionClaimed(key)) continue;
      if (!(await storage.bufferDrainClaims().coversLiveEntry(key, entry))) return false;
      delete entries[key];
      this.lastPersistedAt.delete(key);
      return true;
    }
    return false;
  }

  markDirty(key: string): void {
    this.dirty.add(key);
    this.deleted.delete(key);
  }

  markDeleted(key: string): void {
    this.deleted.add(key);
    this.dirty.delete(key);
    this.lastPersistedAt.delete(key);
  }

  /** Eviction removed `key` from memory: its session file must go, any pending write is moot. */
  markEvicted(keys: readonly string[]): void {
    for (const key of keys) this.markDeleted(key);
  }

  private readonly spillReceipts = new Set<SpillReceipt>();

  markAdmissionIdempotencyDirty(receipt?: SpillReceipt): void {
    if (receipt) this.spillReceipts.add(receipt);
    this.admissionIdempotencyDirty = true;
  }

  private async admissionSaved(): Promise<void> {
    for (const receipt of this.spillReceipts) await receipt.forget();
    this.spillReceipts.clear();
    this.admissionIdempotencyDirty = false;
  }

  hasPending(): boolean {
    return this.dirty.size > 0 || this.deleted.size > 0 || this.admissionIdempotencyDirty;
  }

  /**
   * Persist buffer state. On session-capable storage this writes ONLY the
   * sessions whose state changed since the last successful persist and
   * deletes files for evicted/reset sessions, so the observe path never
   * re-serializes other sessions' turns. On legacy storage it falls back to
   * the whole-state saveBuffer. Files are deleted before dirty writes: a
   * crash mid-persist can then only resurrect already-evicted data (the same
   * exposure as a whole-file rewrite), never drop sessions the state says
   * exist.
   */
  async persist(
    storage: BufferStorage,
    state: BufferState,
    peekEntry: (key: string) => BufferEntryState | undefined,
    reconcile?: { key: string; drained: DrainedTurnSets },
    opts?: BufferPersistOptions,
  ): Promise<BufferPersistOutcome> {
    const drainedTurns = new Map<string, DrainedTurnSets>(
      reconcile ? [[reconcile.key, reconcile.drained]] : [],
    );
    const saveSession = storage.saveBufferSession?.bind(storage);
    const deleteSession = storage.deleteBufferSession?.bind(storage);
    if (!saveSession || !deleteSession) {
      await storage.saveBuffer(state);
      let admissionDeferredMs: number | undefined;
      if (this.admissionIdempotencyDirty && storage.saveBufferAdmissionIdempotency) {
        const nowMs = (opts?.now ?? this.clock)();
        const since = this.lastAdmissionPersistAt === undefined ? Infinity : nowMs - this.lastAdmissionPersistAt;
        if (opts?.allowDeferral === true && since < this.admissionPersistIntervalMs) {
          admissionDeferredMs = this.admissionPersistIntervalMs - since;
        } else {
          await storage.saveBufferAdmissionIdempotency(state);
          await this.admissionSaved();
          this.lastAdmissionPersistAt = nowMs;
        }
      }
      this.dirty.clear();
      this.deleted.clear();
      if (admissionDeferredMs === undefined) this.admissionIdempotencyDirty = false;
      return { handedOver: [], drainedTurns, deferred: [], deferredRetryDelayMs: admissionDeferredMs };
    }
    const now = opts?.now ?? this.clock;
    const handedOver: string[] = [];
    const deferred: string[] = [];
    let nextEligibleAt: number | undefined;
    for (const key of [...this.deleted]) {
      await deleteSession(key);
      this.deleted.delete(key);
    }
    for (const key of [...this.dirty]) {
      const entry = peekEntry(key);
      if (!entry) {
        // A dirty key without state must not be written from a fabricated
        // empty entry: treat it as a deletion instead.
        this.markDeleted(key);
        continue;
      }
      if (opts?.allowDeferral === true && !opts.forceKeys?.has(key) && key !== reconcile?.key) {
        const last = this.lastPersistedAt.get(key);
        if (
          last !== undefined &&
          now() - last < this.deferIntervalMs &&
          estimateEntryBytes(entry) >= BUFFER_SESSION_DEFER_MIN_BYTES &&
          // Fail closed: a backend that omits isBufferSessionClaimed cannot
          // prove the session is unclaimed, so it never defers (PR 3481 review).
          storage.isBufferSessionClaimed?.(key) === false
        ) {
          deferred.push(key);
          const eligibleAt = last + this.deferIntervalMs;
          if (nextEligibleAt === undefined || eligibleAt < nextEligibleAt) {
            nextEligibleAt = eligibleAt;
          }
          continue;
        }
      }
      const saveOutcome = await saveSession(key, entry);
      this.dirty.delete(key);
      this.lastPersistedAt.set(key, now());
      // "handed_over": the entry moved into a drain claim. Content is durable
      // in the claim, so this key's pending state is settled — the caller
      // evicts the in-memory entry on its side.
      if (saveOutcome?.status === "handed_over") handedOver.push(key);
      // A drain tombstone: the turns it extracted must leave this process's
      // copy too, or the owner would extract them a second time.
      if (
        saveOutcome?.drainedTurns &&
        (saveOutcome.drainedTurns.turns.length > 0 || saveOutcome.drainedTurns.retainedTurns.length > 0)
      ) {
        drainedTurns.set(key, saveOutcome.drainedTurns);
      }
      if (saveOutcome?.status === "handed_over") this.lastPersistedAt.delete(key);
    }
    // #3368: never persist admission keys while session bodies are still deferred —
    // a crash after the key lands but before the deferred rewrite would make a
    // same-key retry swallow the unwritten turns.
    let admissionDeferredMs: number | undefined;
    if (this.admissionIdempotencyDirty && deferred.length === 0 && storage.saveBufferAdmissionIdempotency) {
      // COS-825: steady-state passes coalesce this ~1.16 MB rewrite to at most
      // one per interval; the tail write arms deferredRetryDelayMs so it lands
      // even if observes stop. Barriers (allowDeferral omitted) always write.
      const since = this.lastAdmissionPersistAt === undefined ? Infinity : now() - this.lastAdmissionPersistAt;
      if (opts?.allowDeferral === true && since < this.admissionPersistIntervalMs) {
        admissionDeferredMs = this.admissionPersistIntervalMs - since;
      } else {
        await storage.saveBufferAdmissionIdempotency(state);
        await this.admissionSaved();
        this.lastAdmissionPersistAt = now();
      }
    }
    const outcome: BufferPersistOutcome = { handedOver, drainedTurns, deferred };
    if (deferred.length > 0 && nextEligibleAt !== undefined) {
      outcome.deferredRetryDelayMs = Math.max(0, nextEligibleAt - now());
    }
    if (admissionDeferredMs !== undefined) {
      const retry = Math.max(0, admissionDeferredMs);
      if (outcome.deferredRetryDelayMs === undefined || retry < outcome.deferredRetryDelayMs) {
        outcome.deferredRetryDelayMs = retry;
      }
    }
    return outcome;
  }
}
