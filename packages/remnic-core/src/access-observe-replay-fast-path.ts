/**
 * Second-level in-memory replay cache for observe (P0 2026-12-14, issue
 * #3811 follow-up): a runaway client re-sending one idempotencyKey at
 * hundreds of req/s forced a full idempotency-state reload plus a deep
 * response clone PER REPLAY (AccessIdempotencyStore.get does
 * reload({forceRefresh:true}) + JSON.parse(JSON.stringify(response))),
 * ballooning remnic-server RSS and stalling the event loop. Entries mirror
 * store entries handleIdempotentWrite just replayed; the TTL bounds
 * staleness if the store prunes the key first, and the 512-key cap matches
 * the store's own prune ceiling. Least-recently-used eviction: a hit or a
 * re-seed re-inserts its entry, so churn evicts cold keys instead of the hot
 * ones that keep replaying.
 */
import type { EngramAccessObserveResponse } from "./access-service.js";
import { log } from "./logger.js";

const MAX_ENTRIES = 512;
const TTL_MS = 120_000;

type FastEntry = {
  requestHash: string;
  response: EngramAccessObserveResponse;
  expiresAtMs: number;
  hits: number;
};

const entries = new Map<string, FastEntry>();

// Recency: a hit re-inserts its entry so eviction (oldest key first) drops the
// least-recently-USED key. Insertion order alone evicted hot keys first under
// churn — the live host on 2026-12-20 cycled 310 distinct keys per minute through a
// 512-entry map, so the keys that kept replaying were the ones evicted and
// every request fell back to the store's full-state reload.
function touch(key: string, entry: FastEntry): void {
  entries.delete(key);
  entries.set(key, entry);
}

/**
 * True when `key` has a live fast entry whose requestHash matches (the same
 * payload the store replayed). An expired or hash-mismatched entry is dropped
 * lazily here so the caller falls back to the idempotency store — preserving
 * the #1649 reuse-conflict semantics (a same-key different-payload request
 * must reach the store and throw, never be served a foreign response).
 */
export function observeReplayFastPathHas(key: string, requestHash: string): boolean {
  const fast = entries.get(key);
  if (fast === undefined) return false;
  if (fast.requestHash !== requestHash || fast.expiresAtMs <= Date.now()) {
    entries.delete(key);
    return false;
  }
  touch(key, fast);
  return true;
}

/**
 * Serve the cached response for a live fast entry. Counts the hit; warns once
 * per key (at the second hit) so a runaway client is still visible to
 * monitoring without one log line per replay.
 *
 * SAFETY: returns the CACHED response object by reference — observe responses
 * are read-only downstream (serialized to HTTP, never mutated), so sharing
 * the nested arrays across replays allocates only the shallow wrapper.
 */
export function observeReplayFastPathReplay(key: string): EngramAccessObserveResponse {
  const fast = entries.get(key);
  if (fast === undefined) throw new Error("observe replay fast path: missing entry");
  touch(key, fast);
  fast.hits += 1;
  if (fast.hits === 2) {
    log.warn(
      `access-observe-replay fast-path: key ${key} is replaying repeatedly (${fast.hits} hits in its TTL window) — serving cached responses without logging each one (runaway client?)`,
    );
  }
  return { ...fast.response, idempotencyReplay: true };
}

/** Test seam: read a live fast entry (hash/hits/expiry) without mutating it. */
export function observeReplayFastPathEntry(
  key: string,
): { requestHash: string; response: EngramAccessObserveResponse; expiresAtMs: number; hits: number } | undefined {
  return entries.get(key);
}

/** Mirror a store replay into the fast path (cap: oldest-inserted evicted;
 *  the 512-key ceiling matches AccessIdempotencyStore.prune). The requestHash
 *  is stored with the entry so replays only serve the identical payload. */
export function observeReplayFastPathSeed(
  key: string,
  requestHash: string,
  response: EngramAccessObserveResponse,
): void {
  if (entries.size >= MAX_ENTRIES && !entries.has(key)) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  // delete first so a re-seed of a live key also refreshes its recency.
  entries.delete(key);
  entries.set(key, { requestHash, response, expiresAtMs: Date.now() + TTL_MS, hits: 1 });
}

/** Test seam: restore pristine module state (mirrors
 *  resetExtractionLlmHealthForTests in extraction-llm-health.ts). */
export function resetObserveReplayFastPathForTests(): void {
  entries.clear();
}
