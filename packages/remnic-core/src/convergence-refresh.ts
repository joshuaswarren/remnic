import {
  type RebuildMemoryProjectionOptions,
  rebuildMemoryProjection,
} from "./maintenance/rebuild-memory-projection.js";
import type { NamespaceSearchRouter } from "./namespaces/search.js";
import { yieldToEventLoop } from "./recall-qos.js";

type ConvergenceStorage = NonNullable<RebuildMemoryProjectionOptions["storage"]>;

export async function refreshConvergedNamespaces(
  namespaces: readonly string[],
  namespaceSearchRouter: Pick<NamespaceSearchRouter, "updateNamespacesDetailed">,
  getStorage: (namespace: string) => Promise<ConvergenceStorage>,
  searchEnabled: boolean,
): Promise<void> {
  const targetNamespaces = Array.from(new Set(namespaces.map((namespace) => namespace.trim()).filter(Boolean)));
  if (targetNamespaces.length === 0) return;

  // Forced so a min-interval skip cannot masquerade as proof that the
  // converged writes are indexed; a real failure still fails the refresh.
  const searchResult = await namespaceSearchRouter.updateNamespacesDetailed(
    targetNamespaces,
    undefined,
    { strict: true, force: true },
  );
  if (searchEnabled) {
    const eligible = new Set(searchResult.eligibleNamespaces);
    const skipped = targetNamespaces.filter((namespace) => !eligible.has(namespace));
    if (skipped.length > 0) {
      throw new Error(`search refresh skipped namespaces: ${skipped.join(", ")}`);
    }
  }

  // Yield before each namespace rebuild so a long rebuild never monopolizes
  // the event loop: the per-namespace projection rebuild materializes tens of
  // thousands of rows in one synchronous stretch and starved /health + recall
  // for seconds during converge watch (remnic check 133).
  for (const namespace of targetNamespaces) {
    await yieldToEventLoop();
    const storage = await getStorage(namespace);
    await rebuildMemoryProjection({
      memoryDir: storage.dir,
      storage,
      defaultNamespace: namespace,
      dryRun: false,
    });
  }
}
