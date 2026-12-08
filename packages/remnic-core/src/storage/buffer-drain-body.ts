/**
 * Drain-claim body serialization and bounded compaction. The regression this
 * module exists for (2026-12-08 P0): folding a giant inbox into a claim body
 * serialized the WHOLE body as one JSON string — past V8's max string length
 * (~536 MB) `JSON.stringify` throws "Invalid string length", and because the
 * fold ran inside `mergeIntoClaim`, every save (and with it every observe)
 * for the session failed and retried forever. So:
 *
 * - Claim bodies are written CHUNK-wise (envelope pieces + one JSON string
 *   per turn), never as one string, through the optional
 *   `BufferFileIo.writeChunks`; readers still parse the same JSON shape.
 * - A fold whose result would exceed the readable body bound
 *   (`CLAIM_BODY_WRITE_BOUND_BYTES`, comfortably under the string limit so
 *   `parseBody` readers and rollback builds can still read the body whole)
 *   is REFUSED: the content stays in its append-only inbox, which reads
 *   stream (`buffer-drain-inbox.ts`) and the drainer shrinks by draining.
 * - A compaction failure must never fail the hand-in that triggered it: the
 *   inbox keeps the turns either way, so skipping the fold loses nothing.
 */

import { unlink } from "node:fs/promises";

import { log } from "../logger.js";
import type { DrainClaimFile } from "./buffer-drain-claims.js";
import type { BufferTurn } from "../types.js";

/** Largest claim body any writer may create: readers read it as one string (`parseBody`), so it must stay well under V8's ~536.87 MB string limit. */
export const CLAIM_BODY_WRITE_BOUND_BYTES = 256 * 1_048_576;

/**
 * Serialize a claim body as chunks that concatenate to the exact
 * `JSON.stringify({ ...claim, key, foldedRecords })` shape. Per-turn and
 * per-array serialization keeps every piece small; string length is bytes or
 * less (JSON.stringify leaves non-ASCII raw), so a char count is a safe
 * conservative size bound.
 */
export function* serializeClaimBody(claim: DrainClaimFile, foldedRecords?: string[]): Generator<string> {
  yield `{"key":${JSON.stringify(claim.key)},"entry":{"turns":[`;
  for (let i = 0; i < claim.entry.turns.length; i += 1) {
    if (i > 0) yield ",";
    yield JSON.stringify(claim.entry.turns[i]);
  }
  yield `],"lastExtractionAt":${JSON.stringify(claim.entry.lastExtractionAt)},"extractionCount":${claim.entry.extractionCount}`;
  const retained = claim.entry.retainedTurns;
  if (retained && retained.length > 0) {
    yield `,"retainedTurns":[`;
    for (let i = 0; i < retained.length; i += 1) {
      if (i > 0) yield ",";
      yield JSON.stringify(retained[i]);
    }
    yield "]";
  }
  yield `},"claimedAt":${JSON.stringify(claim.claimedAt)}`;
  for (const [name, turns] of [["drained", claim.drained], ["drainedRetained", claim.drainedRetained], ["movedTurns", claim.movedTurns]] as const) {
    if (!turns || turns.length === 0) continue;
    yield `,"${name}":[`;
    for (let i = 0; i < turns.length; i += 1) {
      if (i > 0) yield ",";
      yield JSON.stringify(turns[i]);
    }
    yield "]";
  }
  if (foldedRecords !== undefined) yield `,"foldedRecords":${JSON.stringify(foldedRecords)}`;
  yield "}";
}

/** Yield `chunks` while refusing to pass `bound` total chars: aborts the consumer's write mid-stream. */
export function* boundedClaimBody(chunks: Generator<string>, bound: number, key: string): Generator<string> {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
    if (total > bound) {
      throw new Error(`claim body for ${key} would exceed the ${bound}-byte readable body bound; its inbox stays`);
    }
    yield chunk;
  }
}

/**
 * Fold an inbox past `compactionBytes` into its claim body — inside the claim
 * lock the caller already holds — unless the fold would not fit under
 * `bodyBoundBytes` (estimated from body + inbox bytes, an upper bound of the
 * folded size). Never throws for "too big": the inbox stays, one warning is
 * logged per claim, and the caller's hand-in proceeds.
 */
export async function compactPastBound(deps: {
  key: string;
  inboxPath: string;
  bodyPath: string;
  bodyBoundBytes: number;
  compactionBytes: number;
  /** The inbox stamp read before this call, for the memo re-stamp after a fold. */
  stampBefore: string | null;
  /** Claims this process already warned about (log-once). */
  warned: Set<string>;
  readFolded(): Promise<{ claim: DrainClaimFile; consumed: string[] } | null>;
  writeClaimBody(claim: DrainClaimFile, consumed: string[]): Promise<void>;
  restamp(from: string | null, to: string | null): void;
  readStamp(): Promise<string | null>;
  statSize(filePath: string): Promise<number>;
}): Promise<void> {
  const inboxBytes = await deps.statSize(deps.inboxPath);
  if (inboxBytes < deps.compactionBytes) return;
  const bodyBytes = await deps.statSize(deps.bodyPath);
  // The folded body is at most body + inbox bytes; past the bound the fold
  // could neither be written as a readable body nor folded cheaply on this
  // (observe-side) path, so the inbox stays as is.
  if (bodyBytes + inboxBytes > deps.bodyBoundBytes) {
    if (!deps.warned.has(deps.key)) {
      deps.warned.add(deps.key);
      log.warn(
        `buffer drain: claim ${deps.key} keeps its ${inboxBytes}-byte inbox (${bodyBytes}-byte body: a fold would pass the ${deps.bodyBoundBytes}-byte body bound); reads stream the inbox and the drainer shrinks it`,
      );
    }
    return;
  }
  const folded = await deps.readFolded();
  if (folded === null) return; // Orphan inbox (its claim body is gone): the re-claim path clears it.
  if (folded.consumed.length === 0) {
    // Only torn/unparsable records: deleting them loses nothing (their owners
    // keep the saves pending), and it unblocks the bound.
    await unlink(deps.inboxPath).catch(() => {});
  } else {
    await deps.writeClaimBody(folded.claim, folded.consumed);
  }
  deps.restamp(deps.stampBefore, await deps.readStamp());
}
