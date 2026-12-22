import { log } from "../logger.js";
import { calibratedConfidence, isUnreliable } from "../memory-worth.js";
import { LOCAL_READ_MS } from "../orchestration/recall-interactive.js";
import type { StorageManager } from "../storage.js";
import { listPairsAsync, type ContradictionPair } from "./contradiction-review.js";

/**
 * Unresolved pairs that recall may show while the confidence gate is on. A saved
 * rationale can repeat either claim, so both memories must be stored and reliable.
 * A failed or late read returns no pairs and an `error`, so callers do not cache it.
 */
export async function listReliablePairs(
  storage: Pick<StorageManager, "dir" | "readAllMemories" | "readAllColdMemories">,
  namespace?: string,
): Promise<{ pairs: ContradictionPair[]; error?: unknown }> {
  const signal = AbortSignal.timeout(LOCAL_READ_MS);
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
    const memories = [...(await storage.readAllMemories(read)), ...(await storage.readAllColdMemories(read))];
    const reliable = new Set(
      memories.filter((m) => !isUnreliable(calibratedConfidence(m.frontmatter))).map((m) => m.frontmatter.id),
    );
    return { pairs: pairs.filter((pair) => pair.memoryIds.every((id) => reliable.has(id))) };
  } catch (error) {
    log.debug(`saved contradiction pairs left out of recall: ${error}`);
    return { pairs: [], error };
  }
}
