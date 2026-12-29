/** Bounded multi-session turn admission (#3368 split from buffer.ts). */

import { selectEvictedBufferKeys } from "./buffer-eviction.js";
import {
  hasBufferedAdmissionIdempotencyKey,
  recordBufferedAdmissionIdempotencyKey,
} from "./buffer-admission-idempotency.js";
import { refuseOverCapBatch, resolveMaxTurnsPerSession } from "./buffer-session-cap.js";
import type { PendingCharBudget } from "./buffer-pending-budget.js";
import type { BufferSessionPersistence, BufferStorage } from "./buffer-persistence.js";
import type { BufferIngressCounters } from "./buffer-ingress-counters.js";
import type { AddTurnMutationResult, AddTurnOutcome } from "./buffer-types.js";
import { EVICTION_HOOKS, withoutRawPayload } from "./buffer-turn-helpers.js";
import type { BufferEntryState, BufferState, BufferTurn, PluginConfig } from "./types.js";

export type AddTurnsBoundedOutcome =
  | Array<{ bufferKey: string; turn: BufferTurn; outcome: AddTurnOutcome }>
  | null
  | "duplicate";

/** Why a bounded batch was refused; the batch itself still resolves to null. */
export type BoundedAdmissionRefusal =
  | { reason: "session_turn_cap"; bufferKey: string; maxTurnsPerSession: number }
  | { reason: "session_entry_cap"; maxSessionEntries: number }
  | { reason: "pending_size_cap"; maxPendingChars: number };

export type BoundedRefusalListener = (refusal: BoundedAdmissionRefusal) => void;

export interface AddTurnsBoundedHost {
  readonly config: PluginConfig;
  readonly maxSessionEntries: number;
  get state(): BufferState;
  readonly persistence: BufferSessionPersistence;
  readonly storage: BufferStorage;
  readonly ingress: BufferIngressCounters;
  enqueueMutation<T>(work: () => Promise<T>): Promise<T>;
  loadUnlocked(): Promise<void>;
  reclaimClaimedEntry(exclude: ReadonlySet<string>): Promise<boolean>;
  readonly pendingBudget: PendingCharBudget;
  peekEntry(bufferKey: string): BufferEntryState | null;
  recordTurnUnlocked(bufferKey: string, turn: BufferTurn, capacityChecked: boolean): Promise<AddTurnMutationResult>;
  completeAddTurnOutcome(
    bufferKey: string,
    turn: BufferTurn,
    mutation: AddTurnMutationResult,
  ): Promise<AddTurnOutcome>;
}

export async function addTurnsBoundedWithAdmissionKey(
  host: AddTurnsBoundedHost,
  batches: readonly { bufferKey: string; turns: readonly BufferTurn[] }[],
  admissionKey?: string,
  onRefused?: BoundedRefusalListener,
): Promise<AddTurnsBoundedOutcome> {
  const pending = await host.enqueueMutation(async () => {
    await host.loadUnlocked();
    if (admissionKey && hasBufferedAdmissionIdempotencyKey(host.state, admissionKey)) {
      return "duplicate" as const;
    }
    const receipt = admissionKey ? host.storage.bufferDrainClaims?.().spillReceipt(admissionKey) : undefined;
    if (receipt && admissionKey) {
      const recovered = await receipt.recover();
      if (recovered !== undefined) {
        recordBufferedAdmissionIdempotencyKey(host.state, admissionKey, recovered);
        host.persistence.markAdmissionIdempotencyDirty(receipt);
        return "duplicate" as const;
      }
    }
    const additions: Array<{ bufferKey: string; turn: BufferTurn }> = [];
    for (const batch of batches) {
      for (const turn of batch.turns) {
        additions.push({ bufferKey: batch.bufferKey, turn: withoutRawPayload(turn) });
      }
    }

    const maxTurnsPerSession = resolveMaxTurnsPerSession(host.config.bufferMaxTurnsPerSession);
    // Only the observe path has already pinned the authorized capture scope.
    // Claim-backed stores can durably accept it without a live buffer slot.
    const canSpill = !!host.storage.bufferDrainClaims && additions.every(({ turn }) => turn.acceptedCapture === true);
    const overflow = async (reason: BoundedAdmissionRefusal): Promise<null | []> => {
      const claims = canSpill && host.storage.bufferDrainClaims?.();
      if (!claims) {
        onRefused?.(reason);
        return host.ingress.refuseAll(additions);
      }
      // Under the same mutation lock as duplicate lookup. Never publish the
      // admission receipt (or count success) before the last durable write.
      await claims.spillObserve(additions, maxTurnsPerSession, receipt);
      if (admissionKey) {
        recordBufferedAdmissionIdempotencyKey(host.state, admissionKey, additions.length);
        host.persistence.markAdmissionIdempotencyDirty(receipt);
      }
      for (const { turn } of additions) host.ingress.noteSpilledTurn(turn);
      return []; // The backlog scheduler owns extraction, not the live trigger queue.
    };
    const overCapKey = refuseOverCapBatch((key) => host.peekEntry(key), batches, maxTurnsPerSession, !canSpill);
    if (overCapKey !== null) {
      return overflow({ reason: "session_turn_cap", bufferKey: overCapKey, maxTurnsPerSession });
    }
    if (host.pendingBudget.refuses(host.state, additions.map(({ turn }) => turn), !canSpill)) {
      return overflow({ reason: "pending_size_cap", maxPendingChars: host.pendingBudget.maxChars });
    }
    const entries = host.state.entries ?? {};
    const newKeys = [
      ...new Set(
        additions
          .map(({ bufferKey }) => bufferKey)
          .filter((bufferKey) => host.peekEntry(bufferKey) === null),
      ),
    ];
    const count = Object.keys(entries).length;
    let requiredEvictions = Math.max(0, count + newKeys.length - host.maxSessionEntries);
    if (requiredEvictions > 0) {
      const target = Math.max(0, host.maxSessionEntries - newKeys.length);
      const evicted = selectEvictedBufferKeys(entries, newKeys, target, EVICTION_HOOKS);
      if (newKeys.length > 0 && evicted.length < requiredEvictions &&
          await host.reclaimClaimedEntry(new Set(batches.map((batch) => batch.bufferKey)))) {
        requiredEvictions -= 1;
      }
      if (newKeys.length > 0 && evicted.length < requiredEvictions) {
        return overflow({ reason: "session_entry_cap", maxSessionEntries: host.maxSessionEntries });
      }
      for (const key of evicted) delete entries[key];
      host.persistence.markEvicted(evicted);
    }

    // Still under the mutation lock: if even the full batch fits, no prefix
    // can need pruning. Keep per-turn pruning for over-cap/reclamation cases.
    const capacityChecked = count + newKeys.length <= host.maxSessionEntries;
    const recorded: Array<{ bufferKey: string; turn: BufferTurn; mutation: AddTurnMutationResult }> = [];
    for (const { bufferKey, turn } of additions) {
      recorded.push({ bufferKey, turn, mutation: await host.recordTurnUnlocked(bufferKey, turn, capacityChecked) });
    }
    if (admissionKey) {
      recordBufferedAdmissionIdempotencyKey(host.state, admissionKey, recorded.length);
      host.persistence.markAdmissionIdempotencyDirty();
    }
    return recorded;
  });
  if (pending === "duplicate") return "duplicate";
  if (pending === null) return null;

  const outcomes: Array<{ bufferKey: string; turn: BufferTurn; outcome: AddTurnOutcome }> = [];
  for (const item of pending) {
    outcomes.push({
      bufferKey: item.bufferKey,
      turn: item.turn,
      outcome: await host.completeAddTurnOutcome(item.bufferKey, item.turn, item.mutation),
    });
  }
  return outcomes;
}
