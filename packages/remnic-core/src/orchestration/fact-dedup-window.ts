import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { serializeMutations, withHeldFileLock } from "../utils/serialize-mutations.js";
// Import from the real modules, NOT the ../index.js barrel: a barrel edge
// from orchestration code that explicit-capture.ts imports re-orders module
// initialization and leaves access-boundary's registry in TDZ (#3354).
import { ContentHashIndex } from "../storage/content-hash-index.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";
import { normalizeStoredHashSource } from "./extraction-persist-citation.js";
import { stripAttributesSuffix } from "../structured-attributes.js";
import { log } from "../logger.js";

/**
 * Fact-dedup commit window (codex P2, #1526): with extractionQueueConcurrency
 * > 1 (or daemon + external drain workers), two sessions can both pass the
 * content-hash check at persist time and both write, producing duplicate
 * active copies — the persist-time checks run well before the write, and
 * writeMemory mints a fresh id per write. This module serializes the short
 * "final recheck → write" window per storage dir (in-process chain +
 * fail-closed cross-process fact-dedup.lock, mirroring the profile/meta lock
 * shape: bounded, no LLM or corpus-scale work planned inside, throw BEFORE
 * any read/write when the lock is not acquired). The persist-time check stays
 * OUTSIDE the window exactly like the consolidation LLM call stays outside
 * commitConsolidatedProfile.
 */

export interface FactDedupMatchOptions {
  readonly category: string;
  readonly contentHashDedupKey: string;
  readonly connector?: string;
  readonly citationEnabled: boolean;
  readonly citationTemplate: string;
}

function matchesActiveConnectorDuplicate(memory: MemoryFile, opts: FactDedupMatchOptions): boolean {
  if (memory.frontmatter.category !== opts.category) return false;
  if ((memory.frontmatter.status ?? "active") !== "active") return false;
  // Thread 5 (QPDE5): for procedures the hash is keyed on the full
  // body (title + steps via buildProcedurePersistBody), so compare
  // against contentHashDedupKey — not the canonical title-only form.
  // Thread 3 (QO42V): facts with structuredAttributes get an appended
  // [Attributes: ...] suffix in the stored body that the hash key lacks;
  // strip it before comparing so same-connector enriched facts dedup
  // correctly.
  if (normalizeStoredHashSource(stripAttributesSuffix(memory.content ?? ""), opts.citationEnabled, opts.citationTemplate) !==
    ContentHashIndex.normalizeContent(opts.contentHashDedupKey)) return false;
  return (memory.frontmatter.sourceConnector?.trim() || undefined) === opts.connector;
}

/**
 * Find the confirmed surviving duplicate — the complete predicate (same
 * category, active, same normalized content, same connector) that
 * `confirmActiveFactDuplicate` applies. Shared by the persist-time confirm
 * and the dedup-path contradiction resolve so the resolve re-targets the
 * copy the confirm actually matched, never a content-only lookalike.
 */
export async function findActiveConnectorDuplicate(
  storage: StorageManager,
  opts: FactDedupMatchOptions,
): Promise<MemoryFile | null> {
  const [hotMems, coldMems] = await Promise.all([
    storage.readAllMemories(),
    storage.readAllColdMemories(),
  ]);
  return (
    hotMems.find((m) => matchesActiveConnectorDuplicate(m, opts)) ??
    coldMems.find((m) => matchesActiveConnectorDuplicate(m, opts)) ??
    null
  );
}

/**
 * Connector-aware duplicate confirm: same final semantics as the persist-time
 * check — an authoritative index miss is a clean NOT-duplicate, a hash hit or
 * a non-authoritative/failed lookup must be confirmed against the hot+cold
 * corpus (same category, active, same normalized content, same connector),
 * and a corpus-scan failure fails OPEN so an unverifiable state cannot
 * silently drop content.
 */
export async function confirmActiveFactDuplicate(
  storage: StorageManager,
  opts: FactDedupMatchOptions,
): Promise<boolean> {
  try {
    // One lookup returns the MISS together with the authority behind it, so a
    // stale MISS is never paired with authority from another moment: any
    // second read of authority can rebuild the index and bless it (#3312).
    const lookup = await storage.lookupContentHash(opts.contentHashDedupKey);
    if (!lookup.present && lookup.authoritative) return false;
  } catch {
    // Dedup lookup failed (e.g. the authoritative rebuild could not run). Do
    // NOT fail-open into a possible duplicate — confirm against the corpus.
  }
  try {
    // #2016 cold-tier finding: the authoritative content-hash rebuild unions
    // the HOT and COLD tiers, so a cold-only active copy must still confirm
    // the duplicate and suppress the redundant hot write.
    return (await findActiveConnectorDuplicate(storage, opts)) !== null;
  } catch (err) {
    log.warn(
      `connector-aware dedup scan failed for storage ${storage.dir}; writing fail-open: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

export type FactDedupWindowOutcome<T> = { suppressed: true } | { suppressed: false; result: T };

// A slow cross-process commit can take longer than the foreground's 2s
// acquisition bound. Give a claim's already-generated batch four extra
// acquisition attempts TOTAL, not per fact. Scope to the async run so a
// concurrent live capture never inherits the drain's patience.
const drainWait = new AsyncLocalStorage<{ retries: number }>();

export function withDrainFactLockBudget<T>(run: () => Promise<T>): Promise<T> {
  return drainWait.run({ retries: 4 }, run);
}

/**
 * Run `write` inside the per-dir fact-dedup window: recheck `recheck` (the
 * SAME confirm used at persist time, now under the lock) and suppress as a
 * duplicate when a concurrent session committed the same content first;
 * otherwise write. Lock contention throws (fail closed) — never an unlocked
 * write; the extraction retry path retains the accepted turns.
 */
export async function persistUnderFactDedupWindow<T>(
  storageDir: string,
  recheck: () => Promise<boolean>,
  write: () => Promise<T>,
): Promise<FactDedupWindowOutcome<T>> {
  const budget = drainWait.getStore();
  for (;;) {
    // Rejoin the local queue at the tail between attempts. Only a timed-out
    // acquisition can retry; never replay a recheck, write or I/O error.
    const outcome = await serializeMutations(`fact-dedup:${storageDir}`, () =>
      withHeldFileLock<FactDedupWindowOutcome<T> | null>(
        path.join(storageDir, "fact-dedup.lock"),
        { staleMs: 5_000, maxWaitMs: 2_000, pollMs: 50 },
        async (acquired, lock) => {
          if (!acquired) {
            if (lock.failure === "timeout" && budget && budget.retries > 0) {
              budget.retries -= 1;
              return null;
            }
            throw new Error(`fact write skipped: fact-dedup.lock not acquired (${storageDir})`);
          }
          if (await recheck()) return { suppressed: true };
          return { suppressed: false, result: await write() };
        },
      ),
    );
    if (outcome !== null) return outcome;
  }
}
