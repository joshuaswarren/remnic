import { raceAbort } from "../abort-error.js";
import { log } from "../logger.js";
import { calibratedConfidence, isUnreliable } from "../memory-worth.js";
import { LOCAL_READ_MS } from "../orchestration/recall-interactive.js";
import type { StorageManager } from "../storage.js";
import { listPairsAsync, type ContradictionPair } from "./contradiction-review.js";

/**
 * Unresolved pairs that recall may show while the confidence gate is on. A saved
 * rationale can repeat either claim, so both memories must be stored and reliable.
 * A failed, late or cancelled read returns no pairs and an `error`, so callers do not cache it.
 */
export async function listReliablePairs(
  storage: Pick<StorageManager, "dir" | "readAllMemories" | "readAllColdMemories">,
  namespace?: string,
  callerSignal?: AbortSignal,
): Promise<{ pairs: ContradictionPair[]; error?: unknown }> {
  const timeout = AbortSignal.timeout(LOCAL_READ_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  try {
    let scanFailed = false;
    const { pairs } = await listPairsAsync(storage.dir, {
      filter: "unresolved",
      namespace,
      // The default of 50 would let unreliable pairs crowd out reliable ones.
      limit: 1_000,
      signal,
      onFailed: () => { scanFailed = true; },
    });
    signal.throwIfAborted();
    if (scanFailed) throw new Error("contradiction queue scan failed");
    if (pairs.length === 0) return { pairs };
    const read = { abortSignal: signal };
    const memories = [
      ...(await storage.readAllMemories(read)),
      // The cold directory walk has no abort check of its own.
      ...(await raceAbort(storage.readAllColdMemories(read), signal)),
    ];
    const reliable = new Set(
      memories.filter((m) => !isUnreliable(calibratedConfidence(m.frontmatter))).map((m) => m.frontmatter.id),
    );
    return { pairs: pairs.filter((pair) => pair.memoryIds.every((id) => reliable.has(id))) };
  } catch (error) {
    log.debug(`saved contradiction pairs left out of recall: ${error}`);
    return { pairs: [], error };
  }
}
