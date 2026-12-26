import { log } from "../logger.js";
import type { Orchestrator } from "../orchestrator.js";
import { closeRecallFtsPlans } from "./recall-fts-plan.js";

const pendingWritesByOwner = new WeakMap<Orchestrator, Set<Promise<void>>>();

export function trackRecallWrite(owner: Orchestrator, promise: Promise<void>, label: string): void {
  const observed = promise.catch((err) => {
    log.debug(`${label} failed: ${err}`);
  });
  const pendingWrites = pendingWritesByOwner.get(owner) ?? new Set<Promise<void>>();
  pendingWritesByOwner.set(owner, pendingWrites);
  pendingWrites.add(observed);
  void observed.finally(() => {
    pendingWrites.delete(observed);
    if (pendingWrites.size === 0) pendingWritesByOwner.delete(owner);
  });
}

export async function disposeRecallResources(owner: Orchestrator): Promise<void> {
  try {
    await drainRecallWrites(owner);
  } finally {
    closeRecallFtsPlans();
  }
}

async function drainRecallWrites(owner: Orchestrator): Promise<void> {
  while (true) {
    const pendingWrites = pendingWritesByOwner.get(owner);
    if (!pendingWrites || pendingWrites.size === 0) return;
    await Promise.all(pendingWrites);
  }
}
