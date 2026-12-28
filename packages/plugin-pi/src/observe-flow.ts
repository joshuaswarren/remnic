import type { RemnicClient, ObserveMessage, ObserveOptions } from "./client.js";
import type { RemnicPiConfig } from "./config.js";
import { hashObservedMessage, toObserveMessage } from "./messages.js";
import {
  classifyObserveFailure,
  ObserveOutboxLockBusyError,
  type DrainOptions,
  type ObserveFailureClass,
  type ObserveOutbox,
} from "./outbox.js";

/** Minimal session surface the outbox drain needs. */
export type OutboxSession = { notify: (message: string, level: "info" | "success" | "warning" | "error") => void };

/**
 * The dedup state a delivered outbox entry is recorded into. Delivered
 * identities belong to the session that WROTE the entry, resolved live by
 * `stateForSession`; an entry whose session is gone records nowhere rather
 * than polluting the drainer's set with keys that can never match (#3381).
 */
export type OutboxDrainTarget = {
  observedHashes: Set<string>;
  liveObservedReplayKeys?: Map<string, number>;
};

export const MAX_OBSERVED_HASHES = 2000;

/** Longest a session-start or shutdown replay attempt may take. */
const STARTUP_DRAIN_ATTEMPT_MS = 3000;

/** Longest the session_start hook waits for its replay before moving on. */
const STARTUP_DRAIN_BUDGET_MS = 3000;

export function rememberObservedHash(observedHashes: Set<string>, hash: string): void {
  if (observedHashes.has(hash)) return;
  while (observedHashes.size >= MAX_OBSERVED_HASHES) {
    const oldest = observedHashes.keys().next();
    if (oldest.done) break;
    observedHashes.delete(oldest.value);
  }
  observedHashes.add(hash);
}

export function rememberLiveObservedReplayKey(liveObservedReplayKeys: Map<string, number>, key: string): void {
  liveObservedReplayKeys.set(key, (liveObservedReplayKeys.get(key) ?? 0) + 1);
}

/** Longest synchronous stretch inside a branch scan before yielding to the event loop (#14859). */
export const OBSERVE_SYNC_BUDGET_MS = 5;

/** One identity-cursor slot: how many deliveries share the raw object + which replay key each spent. */
export type RawObservation = { count: number; replayKey?: string };

export function rememberLiveObservedRawMessage(
  liveObservedRawMessages: WeakMap<object, RawObservation>,
  raw: any,
  replayKey?: string,
): void {
  // Uncapped and weak-keyed on purpose: keys are the same message objects
  // pi's branch already retains, so the map adds no object retention of its
  // own — dropped objects release their slots without a manual purge.
  if (!(raw instanceof Object)) return;
  const existing = liveObservedRawMessages.get(raw);
  liveObservedRawMessages.set(raw, { count: (existing?.count ?? 0) + 1, replayKey });
}

function consumeLiveObservedRawMessage(
  liveObservedRawMessages: WeakMap<object, RawObservation> | undefined,
  raw: any,
): RawObservation | false {
  if (liveObservedRawMessages === undefined) return false;
  const observation = liveObservedRawMessages.get(raw);
  if (!observation || observation.count <= 0) return false;
  if (observation.count === 1) liveObservedRawMessages.delete(raw);
  else observation.count -= 1;
  return observation;
}

function consumeLiveObservedReplayKey(liveObservedReplayKeys: Map<string, number>, key: string): boolean {
  const count = liveObservedReplayKeys.get(key) ?? 0;
  if (count <= 0) return false;
  if (count === 1) liveObservedReplayKeys.delete(key);
  else liveObservedReplayKeys.set(key, count - 1);
  return true;
}

export function skipLiveObservedReplayMessages(
  sessionKey: string,
  rawMessages: unknown[],
  liveObservedReplayKeys: Map<string, number>,
): unknown[] {
  if (liveObservedReplayKeys.size === 0) return rawMessages;
  const unobserved: unknown[] = [];
  for (const raw of rawMessages) {
    const message = toObserveMessage(raw);
    if (message && consumeLiveObservedReplayKey(liveObservedReplayKeys, liveReplayKey(message, sessionKey))) {
      continue;
    }
    unobserved.push(raw);
  }
  return unobserved;
}

export function liveReplayKey(message: ObserveMessage, sessionKey: string): string {
  return hashObservedMessage(message, sessionKey, "live-replay");
}

export type CollectUnobservedBranchOptions = {
  /** Enriches a branch entry into the raw message sent to observe (entry identity copy). */
  enrich: (entry: any) => any;
  liveObservedReplayKeys: Map<string, number>;
  liveObservedRawMessages?: WeakMap<object, RawObservation>;
  syncBudgetMs?: number;
};

/**
 * Incremental branch scan for the shutdown replay (#14859). Each entry is first
 * checked against the identity cursor of raw message objects already observed
 * live — an O(1) Map lookup — so a huge session file never pays a full
 * `toObserveMessage` re-parse per entry. Cursor misses fall back to the
 * replay-key check, preserving the old dedupe semantics. Identity hits run as a
 * first pass so a live delivery spends its own linked replay credit before any
 * replay-key hit can consume it (an earlier same-content entry that was never
 * delivered must not spend a later delivery's credit). Both loops yield to the
 * event loop whenever a synchronous stretch exceeds `syncBudgetMs` (default
 * `OBSERVE_SYNC_BUDGET_MS`), keeping the main thread responsive.
 */
export async function collectUnobservedBranchMessages(
  sessionKey: string,
  branch: readonly any[],
  options: CollectUnobservedBranchOptions,
): Promise<unknown[]> {
  const { enrich, liveObservedRawMessages } = options;
  // Scan against the replay credits present at scan start: a background drain
  // can record a credit during the budget yields below, and that credit must
  // not suppress an earlier same-content entry the scan already retained.
  const liveObservedReplayKeys = new Map(options.liveObservedReplayKeys);
  const syncBudgetMs = options.syncBudgetMs ?? OBSERVE_SYNC_BUDGET_MS;
  const unobserved: unknown[] = [];
  let sliceStart = Date.now();
  // Pass 1 — identity-cursor hits. A live delivery spends its own linked
  // replay-key credit here, before pass 2's replay-key fallback can take it
  // for a same-content entry that was never delivered (#3855 review).
  const replayCandidates: unknown[] = [];
  for (const entry of branch) {
    // Budget check on EVERY iteration: skip paths (identity hits, enrich drops,
    // replay dedupe) dominate a large branch just like the parse path, so they
    // must surrender the event loop too (review).
    if (Date.now() - sliceStart >= syncBudgetMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = Date.now();
    }
    const raw = entry?.message;
    const observation = consumeLiveObservedRawMessage(liveObservedRawMessages, raw);
    if (observation) {
      // The same live delivery also holds a replay-key credit — spend it so
      // one observation suppresses exactly one branch entry. Without this the
      // identity skip leaves the credit for a same-content lookalike, which is
      // then wrongly skipped and lost (review).
      if (observation.replayKey) consumeLiveObservedReplayKey(liveObservedReplayKeys, observation.replayKey);
      continue;
    }
    replayCandidates.push(entry);
  }
  // Pass 2 — replay-key dedupe for entries the identity cursor did not claim.
  for (const entry of replayCandidates) {
    if (Date.now() - sliceStart >= syncBudgetMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = Date.now();
    }
    const enriched = enrich(entry);
    if (enriched === null || enriched === undefined) continue;
    if (liveObservedReplayKeys.size > 0) {
      const message = toObserveMessage(enriched);
      if (message && consumeLiveObservedReplayKey(liveObservedReplayKeys, liveReplayKey(message, sessionKey))) continue;
    }
    unobserved.push(enriched);
  }
  return unobserved;
}


/**
 * Replay queued observe entries in order under their per-entry
 * idempotency keys. Bounded attempts per drain; undelivered entries stay
 * queued and the shortfall is surfaced, never silently dropped.
 */
export async function drainObserveOutbox(
  session: OutboxSession,
  client: RemnicClient,
  config: RemnicPiConfig,
  outbox: ObserveOutbox,
  observedHashes: Set<string>,
  liveObservedReplayKeys?: Map<string, number>,
  bounded = false,
  stateForSession?: (sessionKey: string) => OutboxDrainTarget | undefined,
): Promise<void> {
  const drainOptions: DrainOptions = {
    notify: (message, level) => session.notify(message, level),
    // Entries enqueued for a different daemon stay queued for it (#3381).
    destination: config.remnicDaemonUrl,
  };
  if (bounded) {
    drainOptions.maxAttempts = 1;
    drainOptions.maxSends = 1;
  }
  // Why the drain stopped, from the last send. Auth and permanent failures
  // already tell the user why the queue is waiting.
  let stopReason: ObserveFailureClass | undefined;
  const result = await outbox.drain(async (entry, onCheckpoint) => {
    const observeOptions: ObserveOptions = {
      timeoutMs: config.turnRequestTimeoutMs,
      replayNonce: entry.replayNonce ?? entry.id,
      checkpoint: entry.checkpoint,
      onCheckpoint,
    };
    // The entry keeps its original writer's principal; this drainer's own
    // config.principal is only the fallback for pre-field entries.
    if (entry.principal !== undefined) observeOptions.principal = entry.principal;
    if (bounded) {
      observeOptions.maxRetries = 0;
      // One cheap attempt: never let a hanging daemon hold session start or shutdown for a full turn budget.
      observeOptions.timeoutMs = Math.min(config.turnRequestTimeoutMs, STARTUP_DRAIN_ATTEMPT_MS);
    }
    try {
      // The daemon answers a replayed idempotency key with 202 and
      // `idempotencyReplay: true` (the capture was already admitted). That is
      // a DELIVERY, not a failure: resolving here removes the entry, so a
      // capture admitted on an earlier attempt is never re-queued (COS-825).
      await client.observe(entry.sessionKey, entry.cwd, entry.messages, observeOptions);
      stopReason = undefined;
    } catch (err) {
      stopReason = err instanceof Error ? classifyObserveFailure(err) : "retry-ambiguous";
      throw err;
    }
    // Delivered: remember identity so later turns and the shutdown replay skip
    // these. The hashes and replay keys embed the entry's OWN sessionKey, so
    // they are recorded in that session's state (#3381): a drain running under
    // another session must not file them in its own set, where they can never
    // match, while the writer's shutdown resends the same turns under a new
    // nonce. A writer session that is not live has no in-memory state to teach;
    // its persisted hashes cannot be written from here, so nothing is recorded.
    const target = stateForSession ? stateForSession(entry.sessionKey) : { observedHashes, liveObservedReplayKeys };
    if (target) {
      for (const hash of entry.messageHashes) {
        if (hash !== null) rememberObservedHash(target.observedHashes, hash);
      }
      if (target.liveObservedReplayKeys) {
        for (const message of entry.messages) {
          rememberLiveObservedReplayKey(target.liveObservedReplayKeys, liveReplayKey(message, entry.sessionKey));
        }
      }
    }
  }, drainOptions);
  // Entries bound to another daemon are pending for IT, not saturation here.
  // Only a stop caused by an actual failed send (capacity/ambiguous) reports
  // saturation; a successful bounded send leaving entries is normal pacing.
  const pendingForUs = result.pending - (result.foreign ?? 0);
  if (
    pendingForUs > 0 &&
    !result.skipped &&
    (stopReason === "retry-capacity" || stopReason === "retry-ambiguous")
  ) {
    session.notify(
      `Remnic observe outbox: ${pendingForUs} queued capture(s) still pending (daemon saturated); they will retry on the next successful contact`,
      "warning",
    );
  }
}

/** Background drains per outbox, so callers (shutdown, tests) can wait for them. */
const inFlightDrains = new WeakMap<ObserveOutbox, Set<Promise<void>>>();

/**
 * Drain coalescing (COS-825): every pi process on the host drains the SAME
 * outbox file after every live observe, so a queued capture was re-sent by
 * every pane on every turn. A background drain may start at most once per
 * this window per process — unless an entry is due, which always drains.
 */
const DEFAULT_DRAIN_COALESCE_MS = 30_000;
const lastBackgroundDrainStartAt = new WeakMap<ObserveOutbox, number>();

export type StartObserveOutboxDrainOptions = {
  /** Coalesce window override (tests). Default 30s. */
  coalesceMs?: number;
};

/**
 * Replay queued entries after a successful live observe. The returned promise never rejects;
 * live hooks ignore it (background), shutdown awaits it (`bounded`: no retries or backoff).
 *
 * In the BACKGROUND case: The live
 * hook must neither wait for the drain (retries and Retry-After sleeps can add up to
 * about 84 s against the host's ~30 s handler window) nor see its failures: a drain
 * problem is reported as an outbox warning and never re-queues the live turns, which
 * the daemon already accepted. `OutboxSession.notify` may throw once the UI is gone,
 * so the report itself is guarded. Losing the outbox file lock to another process is
 * a normal skip (that process is already draining the shared file) and stays silent.
 */
export function startObserveOutboxDrain(
  session: OutboxSession,
  client: RemnicClient,
  config: RemnicPiConfig,
  outbox: ObserveOutbox,
  observedHashes: Set<string>,
  liveObservedReplayKeys?: Map<string, number>,
  bounded = false,
  stateForSession?: (sessionKey: string) => OutboxDrainTarget | undefined,
  options?: StartObserveOutboxDrainOptions,
): Promise<void> {
  const beginDrain = (): Promise<void> => {
    lastBackgroundDrainStartAt.set(outbox, Date.now());
    return drainObserveOutbox(session, client, config, outbox, observedHashes, liveObservedReplayKeys, bounded, stateForSession)
      .catch((err: Error) => {
        if (err instanceof ObserveOutboxLockBusyError) return;
        try {
          // The drain only throws Errors (write failure, unexpected state); coerce defensively for the message.
          session.notify(`Remnic observe outbox drain failed: ${String(err.message ?? err)}`, "warning");
        } catch {
          // The session UI is gone; the queue itself is untouched and replays next time.
        }
      });
  };
  // Only BACKGROUND drains coalesce; startup and shutdown replays always run.
  const coalescingApplies = !bounded && withinDrainCoalesceWindow(outbox, options?.coalesceMs);
  const run: Promise<void> = (coalescingApplies ? maybeCoalescedDrain(outbox, config, beginDrain) : beginDrain()).finally(
    () => {
      inFlightDrains.get(outbox)?.delete(run);
    },
  );
  const running = inFlightDrains.get(outbox) ?? new Set<Promise<void>>();
  running.add(run);
  inFlightDrains.set(outbox, running);
  return run;
}

function withinDrainCoalesceWindow(outbox: ObserveOutbox, coalesceMs = DEFAULT_DRAIN_COALESCE_MS): boolean {
  if (coalesceMs <= 0) return false;
  const last = lastBackgroundDrainStartAt.get(outbox);
  return last !== undefined && Date.now() - last < coalesceMs;
}

/** Inside the coalesce window: run only when an entry is due; otherwise skip silently. */
function maybeCoalescedDrain(outbox: ObserveOutbox, config: RemnicPiConfig, beginDrain: () => Promise<void>): Promise<void> {
  return outbox
    .hasDueEntry(config.remnicDaemonUrl)
    .catch(() => true)
    .then((due) => (due ? beginDrain() : Promise.resolve()));
}

/** Resolves when every background drain started for this outbox has finished. */
export async function settleObserveOutboxDrain(outbox: ObserveOutbox): Promise<void> {
  const running = inFlightDrains.get(outbox);
  if (running) await Promise.all([...running]);
}

/**
 * Session-start replay: one bounded attempt that can neither reject the `session_start`
 * hook nor hold it past `STARTUP_DRAIN_BUDGET_MS`. The drain has its own catch (via
 * startObserveOutboxDrain); if it is still running at the deadline (a locked outbox file,
 * a hanging daemon) the hook moves on and the drain finishes in the background.
 */
export async function drainObserveOutboxAtStartup(
  session: OutboxSession,
  client: RemnicClient,
  config: RemnicPiConfig,
  outbox: ObserveOutbox,
  observedHashes: Set<string>,
  liveObservedReplayKeys?: Map<string, number>,
  stateForSession?: (sessionKey: string) => OutboxDrainTarget | undefined,
): Promise<void> {
  const drain = startObserveOutboxDrain(session, client, config, outbox, observedHashes, liveObservedReplayKeys, true, stateForSession);
  const { promise: deadline, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, STARTUP_DRAIN_BUDGET_MS);
  timer.unref();
  try {
    await Promise.race([drain, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
