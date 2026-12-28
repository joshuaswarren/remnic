import { raceAbort } from "../abort-error.js";
import { log } from "../logger.js";
import { calibratedConfidence, isUnreliable } from "../memory-worth.js";
import { LOCAL_READ_MS } from "../orchestration/recall-interactive.js";
import type { StorageManager } from "../storage.js";
import { listPairsAsync, type ContradictionPair } from "./contradiction-review.js";

type ReliablePairStorage = Pick<
  StorageManager,
  "dir" | "getMemoryCorpusVersion" | "readAllMemories" | "readAllColdMemories"
>;

/**
 * Unresolved pairs that recall may show while the confidence gate is on. A saved
 * rationale can repeat either claim, so both memories must be stored and reliable.
 * A failed, late or cancelled read returns no pairs and an `error`, so callers do not cache it.
 */
export async function listReliablePairs(
  storage: ReliablePairStorage,
  namespace?: string,
  callerSignal?: AbortSignal,
): Promise<{ pairs: ContradictionPair[]; error?: unknown }> {
  const timeout = AbortSignal.timeout(LOCAL_READ_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  try {
    // Race the whole load: parts of the storage readers do not check the signal.
    return { pairs: await raceAbort(loadReliablePairs(storage, namespace, signal), signal) };
  } catch (error) {
    log.debug(`saved contradiction pairs left out of recall: ${error}`);
    return { pairs: [], error };
  }
}

async function loadReliablePairs(
  storage: ReliablePairStorage,
  namespace: string | undefined,
  signal: AbortSignal,
): Promise<ContradictionPair[]> {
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
  if (pairs.length === 0) return pairs;
  const read = { abortSignal: signal };
  const version = storage.getMemoryCorpusVersion();
  const memories = [...(await storage.readAllMemories(read)), ...(await storage.readAllColdMemories(read))];
  // The caller caches under the current version, so an older read must not be stored there.
  if (storage.getMemoryCorpusVersion() !== version) throw new Error("memories changed during the read");
  const reliable = new Set(
    memories.filter((m) => !isUnreliable(calibratedConfidence(m.frontmatter))).map((m) => m.frontmatter.id),
  );
  return pairs.filter((pair) => pair.memoryIds.every((id) => reliable.has(id)));
}
