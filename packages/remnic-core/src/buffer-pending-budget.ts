/**
 * Global size bound on buffered, not-yet-extracted turns.
 *
 * The session and per-session caps count entries and turns, so large turns
 * could still fill the heap while extraction is failing. This bounds the text
 * held across all sessions. Over the bound, admission is refused; buffered
 * turns are never dropped.
 */

import { getHeapStatistics } from "node:v8";

import { BufferAdmissionRefusedError } from "./buffer-admission.js";
import { log } from "./logger.js";
import type { BufferState, BufferTurn } from "./types.js";

/** One eighth of the V8 heap limit, in string characters (two bytes each at worst). */
export const DEFAULT_PENDING_CHAR_BUDGET = Math.floor(getHeapStatistics().heap_size_limit / 8);

/** Live capture refused because buffered backlog already fills the size budget. Retryable. */
export class BufferPendingSizeRefusedError extends BufferAdmissionRefusedError {
  constructor(bufferKey: string, maxPendingChars: number) {
    super(bufferKey, 0);
    this.message =
      `buffer[${bufferKey}]: live capture refused, buffered backlog is at the size limit ` +
      `(${maxPendingChars} characters). Retry after extraction drains the buffer`;
  }
}

const turnSizes = new WeakMap<BufferTurn, number>();

/** Memoized per turn object, so each admission costs one lookup per held turn. */
function turnChars(turn: BufferTurn): number {
  let size = turnSizes.get(turn);
  if (size === undefined) {
    size = turn.content.length;
    // Serialized once per turn; most turns carry neither field.
    if (turn.rawContent !== undefined || turn.parts !== undefined) {
      size += JSON.stringify([turn.rawContent, turn.parts]).length;
    }
    turnSizes.set(turn, size);
  }
  return size;
}

export function pendingChars(state: BufferState): number {
  let total = 0;
  const lists = state.entries
    ? Object.values(state.entries).flatMap((entry) => [entry.turns, entry.retainedTurns ?? []])
    : [state.turns ?? []];
  for (const turns of lists) for (const turn of turns) total += turnChars(turn);
  return total;
}

/** True (and warned) when admitting `incoming` would pass the budget. */
export function refuseOverPendingBudget(
  state: BufferState,
  incoming: readonly BufferTurn[],
  maxPendingChars: number,
): boolean {
  let total = pendingChars(state);
  for (const turn of incoming) total += turnChars(turn);
  if (total <= maxPendingChars) return false;
  log.warn(`buffer: capture refused, buffered backlog is at the size limit (${maxPendingChars} characters)`);
  return true;
}
