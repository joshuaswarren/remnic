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
import { bufferTurnIdentityKey, subtractBufferTurns } from "../buffer-turn-helpers.js";
import type { DrainClaimFile } from "./buffer-drain-claims.js";
import type { InboxRecord } from "./buffer-drain-inbox.js";
import type { BufferEntryState, BufferTurn } from "../types.js";

/** Largest claim body any writer may create: readers read it as one string (`parseBody`), so it must stay well under V8's ~536.87 MB string limit. */
export const CLAIM_BODY_WRITE_BOUND_BYTES = 256 * 1_048_576;
/**
 * The bound DRAINER writes (writeEntry progress, ack, foldAllInboxes) sit at:
 * claims between the observe-side bound and this can still drain (their folds
 * are written chunk-wise and parseBody readers can still read them whole), so
 * it sits just under V8's max string length with headroom for parse overhead.
 */
export const DRAIN_BODY_WRITE_BOUND_BYTES = 500 * 1_048_576;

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

/** Yield `chunks` while refusing to pass `bound` total UTF-8 bytes: aborts the consumer's write mid-stream. */
export function* boundedClaimBody(chunks: Generator<string>, bound: number, key: string): Generator<string> {
  let total = 0;
  for (const chunk of chunks) {
    total += Buffer.byteLength(chunk, "utf8");
    if (total > bound) {
      throw new Error(`claim body for ${key} would exceed the ${bound}-byte readable body bound; its inbox stays`);
    }
    yield chunk;
  }
}

function turnCounts(turns: readonly BufferTurn[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const turn of turns) {
    const key = bufferTurnIdentityKey(turn);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Append the incoming occurrences the claim does not hold yet. `counts` is the
 * claim's per-identity occurrence count at the START of this merge (it is
 * updated after, not during, so two equal incoming turns can both land) and
 * stays in step across successive merges, so folding N records costs one pass
 * over the claim instead of N.
 */
function appendNewOccurrences(target: BufferTurn[], counts: Map<string, number>, incoming: readonly BufferTurn[]): void {
  const incomingCounts = new Map<string, number>();
  const added: string[] = [];
  for (const turn of incoming) {
    const key = bufferTurnIdentityKey(turn);
    const count = (incomingCounts.get(key) ?? 0) + 1;
    incomingCounts.set(key, count);
    if (count > (counts.get(key) ?? 0)) {
      target.push(turn);
      added.push(key);
    }
  }
  for (const key of added) counts.set(key, (counts.get(key) ?? 0) + 1);
}

function preserveSourceOccurrences(
  target: BufferTurn[],
  source: readonly BufferTurn[],
  identity: string,
): void {
  const targetCount = turnCounts(target).get(identity) ?? 0;
  let sourceCount = 0;
  for (const turn of source) {
    if (bufferTurnIdentityKey(turn) !== identity) continue;
    sourceCount += 1;
    if (sourceCount > targetCount) target.push(turn);
  }
}

function appendUnmatched(
  snapshot: readonly BufferTurn[],
  matchedCounts: ReadonlyMap<string, number>,
  unmatched: BufferTurn[],
): void {
  const remaining = new Map(matchedCounts);
  for (const turn of snapshot) {
    const key = bufferTurnIdentityKey(turn);
    const matched = remaining.get(key) ?? 0;
    if (matched > 0) remaining.set(key, matched - 1);
    else unmatched.push(turn);
  }
}

function removeOneByIdentity(turns: BufferTurn[], identity: string): boolean {
  const index = turns.findIndex((turn) => bufferTurnIdentityKey(turn) === identity);
  if (index < 0) return false;
  turns.splice(index, 1);
  return true;
}

function takeByIdentity(source: readonly BufferTurn[], identity: string, count: number): BufferTurn[] {
  return source.filter((turn) => bufferTurnIdentityKey(turn) === identity).slice(0, count);
}

/**
 * The claim a reader sees: the body with every not-yet-compacted inbox record
 * merged in order. A record whose id the body already lists (`foldedRecords`)
 * was consumed by a compaction whose inbox delete never ran, so it is skipped
 * exactly. Each tombstone applies only to the incoming copy in the list the
 * turn was extracted from — this is also what keeps an oversized claim's
 * KEPT inbox honest after a progress write: records replay on every fold and
 * their already-extracted occurrences drop out via the drained tombstones.
 */
export function foldRecords(claim: DrainClaimFile, records: readonly InboxRecord[]): DrainClaimFile {
  const consumed = new Set(claim.foldedRecords);
  const fresh = records.filter((record) => !consumed.has(record.id));
  if (fresh.length === 0) return claim;
  const turns = [...claim.entry.turns];
  const retainedTurns = [...(claim.entry.retainedTurns ?? [])];
  const activeCounts = turnCounts(turns);
  const retainedCounts = turnCounts(retainedTurns);
  const entry: BufferEntryState = { turns: [], lastExtractionAt: claim.entry.lastExtractionAt, extractionCount: claim.entry.extractionCount };
  for (const { entry: incoming } of fresh) {
    appendNewOccurrences(turns, activeCounts, subtractBufferTurns(incoming.turns, claim.drained ?? []));
    appendNewOccurrences(retainedTurns, retainedCounts, subtractBufferTurns(incoming.retainedTurns ?? [], claim.drainedRetained ?? []));
    const stamps = [entry.lastExtractionAt, incoming.lastExtractionAt].filter(
      (value): value is string => value !== null && value !== undefined,
    );
    entry.lastExtractionAt = stamps.sort().at(-1) ?? null;
    entry.extractionCount = Math.max(entry.extractionCount, incoming.extractionCount);
  }
  entry.turns = turns;
  if (retainedTurns.length > 0) entry.retainedTurns = retainedTurns;
  return { ...claim, entry };
}

/** What one drainer progress write produces: updated tombstones, cross-list
 * bookkeeping, and the claim's next entry. */
export interface DrainProgress {
  drained: BufferTurn[];
  drainedRetained: BufferTurn[];
  moved: BufferTurn[];
  next: BufferEntryState;
}

/**
 * The seen-vs-remainder heart of a drainer progress write, pure so it can be
 * tested without files: which of `seen`'s turns were actually extracted,
 * which crossed lists, and what the claim's next entry is.
 */
export function computeDrainProgress(deps: {
  seenTurns: readonly BufferTurn[];
  seenRetained: readonly BufferTurn[];
  entry: BufferEntryState;
  /** The claim's tombstones so far; extracted turns are APPENDED to these. */
  drained: readonly BufferTurn[];
  drainedRetained: readonly BufferTurn[];
  movedTurns: readonly BufferTurn[] | undefined;
  lateTurns: readonly BufferTurn[];
  lateRetained: readonly BufferTurn[];
}): DrainProgress {
  const { seenTurns, seenRetained } = deps;
  const entryRetained = deps.entry.retainedTurns ?? [];
  const seenActiveCounts = turnCounts(seenTurns);
  const seenRetainedCounts = turnCounts(seenRetained);
  const activeOutputCounts = turnCounts(deps.entry.turns);
  const retainedOutputCounts = turnCounts(entryRetained);
  const matchedActiveCounts = new Map<string, number>();
  const matchedRetainedCounts = new Map<string, number>();
  const ambiguousIdentities = new Set<string>();
  const identityKeys = new Set([
    ...seenActiveCounts.keys(),
    ...seenRetainedCounts.keys(),
  ]);
  const crossedCounts = new Map<string, number>();
  for (const identity of identityKeys) {
    const seenActive = seenActiveCounts.get(identity) ?? 0;
    const seenRetainedCount = seenRetainedCounts.get(identity) ?? 0;
    const activeOutput = activeOutputCounts.get(identity) ?? 0;
    const retainedOutput = retainedOutputCounts.get(identity) ?? 0;
    if (seenActive > 0 && seenRetainedCount > 0 && activeOutput + retainedOutput > 0) {
      // Equal identities across source lists cannot reveal which original
      // occurrence survived a cross-list move. Keep both source lists
      // pending until a later progress write removes every copy.
      matchedActiveCounts.set(identity, seenActive);
      matchedRetainedCounts.set(identity, seenRetainedCount);
      ambiguousIdentities.add(identity);
      continue;
    }
    const matchedActive = Math.min(seenActive, activeOutput);
    const matchedRetained = Math.min(seenRetainedCount, retainedOutput);
    const activeMovedToRetained = Math.min(
      seenActive - matchedActive,
      retainedOutput - matchedRetained,
    );
    const retainedMovedToActive = Math.min(
      seenRetainedCount - matchedRetained,
      activeOutput - matchedActive,
    );
    matchedActiveCounts.set(identity, matchedActive + activeMovedToRetained);
    matchedRetainedCounts.set(identity, matchedRetained + retainedMovedToActive);
    const crossed = activeMovedToRetained + retainedMovedToActive;
    if (crossed > 0) crossedCounts.set(identity, crossed);
  }
  // A pending copy that crossed lists stays tombstoned in its ORIGINAL
  // list too once it is extracted. A copy that crosses back is home again.
  const moved = [...(deps.movedTurns ?? [])];
  for (const [identity, crossed] of crossedCounts) {
    let returned = 0;
    while (returned < crossed && removeOneByIdentity(moved, identity)) returned += 1;
    moved.push(...takeByIdentity([...seenTurns, ...seenRetained], identity, crossed - returned));
  }
  const extractedActive: BufferTurn[] = [];
  appendUnmatched(seenTurns, matchedActiveCounts, extractedActive);
  const extractedRetained: BufferTurn[] = [];
  appendUnmatched(seenRetained, matchedRetainedCounts, extractedRetained);
  const drained = [...deps.drained, ...extractedActive];
  const drainedRetained = [...deps.drainedRetained, ...extractedRetained];
  for (const turn of extractedActive) {
    if (removeOneByIdentity(moved, bufferTurnIdentityKey(turn))) drainedRetained.push(turn);
  }
  for (const turn of extractedRetained) {
    if (removeOneByIdentity(moved, bufferTurnIdentityKey(turn))) drained.push(turn);
  }
  // Source occurrences of an ambiguous identity are restored BEFORE late
  // arrivals are appended, so a late equal turn cannot stand in for them.
  const keptTurns = [...deps.entry.turns];
  const keptRetained = [...entryRetained];
  for (const identity of ambiguousIdentities) {
    preserveSourceOccurrences(keptTurns, seenTurns, identity);
    preserveSourceOccurrences(keptRetained, seenRetained, identity);
  }
  const next: BufferEntryState = { ...deps.entry, turns: [...keptTurns, ...deps.lateTurns] };
  const nextRetained = [...keptRetained, ...deps.lateRetained];
  if (nextRetained.length > 0) next.retainedTurns = nextRetained;
  return { drained, drainedRetained, moved, next };
}

/**
 * Trim oldest drained history until a prospective progress body fits `bound`.
 * On an oversized claim the drainer must still record progress: extracted
 * turns are durably done, so beyond the bound the OLDEST tombstones are
 * dropped — the only cost is a narrower duplicate-suppression window for very
 * old identities (a redelivered duplicate would be re-extracted, never lost).
 * Returns the claim unchanged when even the pending content alone exceeds the
 * bound; the caller surfaces that as a failed (retryable) drain run.
 */
export function fitProgressBody(claim: DrainClaimFile, bound: number): DrainClaimFile {
  const size = (candidate: DrainClaimFile) =>
    Array.from(serializeClaimBody(candidate)).reduce((total, chunk) => total + chunk.length, 0);
  let fitted = claim;
  for (let size0 = size(fitted); size0 > bound; size0 = size(fitted)) {
    const drained = fitted.drained ?? [];
    const drainedRetained = fitted.drainedRetained ?? [];
    if (drained.length === 0 && drainedRetained.length === 0) return fitted;
    const cutActive = Math.ceil(drained.length / 4);
    const cutRetained = Math.ceil(drainedRetained.length / 4);
    if (cutActive === 0 && cutRetained === 0) return fitted;
    fitted = { ...fitted, drained: drained.slice(cutActive), drainedRetained: drainedRetained.slice(cutRetained) };
  }
  return fitted;
}

/**
 * Fold an inbox past `compactionBytes` into its claim body — inside the claim
 * lock the caller already holds — unless the fold would not fit under
 * `bodyBoundBytes` (estimated from body + inbox bytes, an upper bound of the
 * folded size). Never throws for "too big": the inbox stays, one warning is
 * logged per claim, and the caller's hand-in proceeds.
 */
/** Claims whose skipped compaction already warned (log-once per process, not
 * per store instance — a daemon restart resets it and that is fine). */
const compactionWarnedKeys = new Set<string>();

export async function compactPastBound(deps: {
  key: string;
  inboxPath: string;
  bodyPath: string;
  bodyBoundBytes: number;
  compactionBytes: number;
  /** The inbox stamp read before this call, for the memo re-stamp after a fold. */
  stampBefore: string | null;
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
    if (!compactionWarnedKeys.has(deps.key)) {
      compactionWarnedKeys.add(deps.key);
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
