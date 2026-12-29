import { randomUUID } from "node:crypto";

import { isDaemonUnreachableError, type RemnicClient, type ObserveCheckpoint, type ObserveMessage, type ObserveOptions } from "./client.js";
import type { RemnicPiConfig } from "./config.js";
import { boundedReplayMessagesYielding, observedMessageDedupeKey, toObserveMessage } from "./messages.js";
import type { ObserveOutbox } from "./outbox.js";
import type { RawObservation } from "./observe-flow.js";
import type { RecallTimeoutBreaker } from "./recall-timeout-breaker.js";
import type { PiSessionState } from "./session-state.js";
import { refreshOfflineStatusLabel } from "./status-label.js";
import {
  OBSERVE_SYNC_BUDGET_MS,
  liveReplayKey,
  startObserveOutboxDrain,
  rememberLiveObservedRawMessage,
  rememberLiveObservedReplayKey,
  rememberObservedHash,
} from "./observe-flow.js";
import type { PiContextSnapshot } from "./index.js";

// Keep the pre-enrichment identity for pending lookups without adding fields to the wire body.
export const ORIGINAL_MESSAGE = Symbol("originalMessage");

export async function observeMessagesForSession(
  session: PiContextSnapshot,
  client: RemnicClient,
  rawMessages: unknown[],
  observedHashes: Set<string>,
  liveObservedReplayKeys?: Map<string, number>,
  config?: RemnicPiConfig,
  forceAttempt = false,
  outbox?: ObserveOutbox | null,
  state?: PiSessionState,
  recallTimeoutBreaker?: RecallTimeoutBreaker,
  sessionStates?: Map<string, PiSessionState>,
  // Records the raw objects the branch itself holds so a later scan can match
  // them by identity; callers passing enriched copies must leave this unset.
  liveObservedRawMessages?: WeakMap<object, RawObservation>,
): Promise<void> {
  const messages: ObserveMessage[] = [];
  const messageHashes: Array<string | null> = [];
  const rawByMessage: unknown[] = [];
  const pendingHashes = new Set<string>();
  // Suppress only hashes a drain on THIS daemon would deliver — an entry bound
  // to another destination never reaches this daemon and must not skip capture here (#3504 review).
  const outboxPending = outbox ? await outbox.pendingHashes(config?.remnicDaemonUrl) : new Set<string>();
  let parseSliceStart = Date.now();
  for (const raw of rawMessages) {
    // A large tail must not freeze the main thread (#14859): yield whenever
    // this stretch outruns the sync budget — on every iteration, since the
    // dedupe-skip paths are most of the work on a big branch (review).
    if (Date.now() - parseSliceStart >= OBSERVE_SYNC_BUDGET_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      parseSliceStart = Date.now();
    }
    const message = toObserveMessage(raw);
    if (!message) continue;
    const hash = observedMessageDedupeKey(message, session.sessionKey);
    if (hash && (observedHashes.has(hash) || pendingHashes.has(hash))) continue;
    // Already durably queued for replay — never re-send it live under a fresh
    // (different) request identity, or the daemon would ingest it twice.
    if (hash && outboxPending.has(hash)) continue;
    if (outboxPending.size && raw instanceof Object && ORIGINAL_MESSAGE in raw) {
      const liveHash = observedMessageDedupeKey({ ...message, rawContent: raw[ORIGINAL_MESSAGE] }, session.sessionKey);
      if (liveHash && outboxPending.has(liveHash)) continue;
    }
    if (hash) pendingHashes.add(hash);
    messages.push(message);
    messageHashes.push(hash);
    rawByMessage.push(raw);
  }
  const drain = async () => {
    if (!outbox || !config) return;
    const replay = startObserveOutboxDrain(
      session, client, config, outbox, observedHashes, liveObservedReplayKeys, forceAttempt,
      sessionStates && ((key) => sessionStates.get(key)),
    );
    if (forceAttempt) await replay;
  };
  if (messages.length === 0) {
    // Shutdown may find only queued messages. Replay their original requests, not enriched copies.
    if (forceAttempt && outboxPending.size) await drain();
    return;
  }
  // Bound oversized raw bodies BEFORE the first send (#3381 item 11): the
  // daemon dedupes on an idempotency key hashed over the exact body, so the
  // live body, the persisted outbox entry and its later replay must stay
  // identical or a lost-response replay ingests twice.
  const sendMessages = await boundedReplayMessagesYielding(messages, (message, level) => session.notify(message, level));
  // Live turn hooks are bounded by the per-turn budget to protect the host's
  // ~30s handler window (#1626). Shutdown is teardown with no such constraint,
  // so the forced replay uses the general request budget — otherwise a large
  // unobserved branch would time out exactly when forceAttempt tried to save it
  // (cursor review).
  // One replay identity per logical observe: the live attempt, any retry of it and a
  // later outbox replay all send the same key, so the daemon can dedupe a lost response.
  const replayNonce = randomUUID();
  let checkpoint: ObserveCheckpoint | undefined;
  const queue = async (reason: string): Promise<boolean> => {
    if (!outbox || !config) return false;
    try {
      await outbox.enqueue(
        {
          sessionKey: session.sessionKey, cwd: session.cwd, messages: sendMessages, messageHashes,
          replayNonce, checkpoint, principal: config.principal, destination: config.remnicDaemonUrl,
        },
        (message, level) => session.notify(message, level),
      );
      return true;
    } catch (enqueueErr) {
      session.notify(
        `Remnic observe failed and could not be queued: ${enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr)} (original error: ${reason})`,
        "error",
      );
      return false;
    }
  };
  // Cooldown suppresses network attempts, not capture. Don't depend on a
  // potentially enormous shutdown replay (or even an orderly shutdown).
  if (config && !forceAttempt && !client.isReachable()) {
    await queue("daemon cooldown");
    return;
  }
  const observeOptions: ObserveOptions = { replayNonce, onCheckpoint: (accepted) => { checkpoint = accepted; } };
  if (config) observeOptions.timeoutMs = forceAttempt ? config.requestTimeoutMs : config.turnRequestTimeoutMs;
  try {
    await client.observe(session.sessionKey, session.cwd, sendMessages, observeOptions);
    if (config) client.markReachable();
    if (state && config) refreshOfflineStatusLabel(session, state, config, recallTimeoutBreaker?.isTripped() ?? false);
    for (const hash of pendingHashes) rememberObservedHash(observedHashes, hash);
    if (liveObservedReplayKeys || liveObservedRawMessages) {
      for (let i = 0; i < sendMessages.length; i += 1) {
        const replayKey = liveReplayKey(sendMessages[i], session.sessionKey);
        if (liveObservedReplayKeys) rememberLiveObservedReplayKey(liveObservedReplayKeys, replayKey);
        if (liveObservedRawMessages) rememberLiveObservedRawMessage(liveObservedRawMessages, rawByMessage[i], replayKey);
      }
    }
    // Successful contact is the drain trigger: replay anything queued while the
    // daemon was refusing work. It runs in the background with its own error
    // handling, so it can neither delay this hook nor turn a delivered live turn
    // into a failed (and re-queued) one.
    await drain();
  } catch (err) {
    if (config && err instanceof Error && isDaemonUnreachableError(err)) client.markUnreachable(config.daemonCooldownMs);
    if (!outbox || !config) {
      session.notify(`Remnic observe failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
      return;
    }
    const reason = err instanceof Error ? err.message : String(err);
    if (!await queue(reason)) return;
    session.notify(
      `Remnic observe deferred: ${messages.length} message(s) queued durably for retry — ${reason}`,
      "warning",
    );
  }
}
