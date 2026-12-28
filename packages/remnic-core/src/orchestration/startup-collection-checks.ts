import { log } from "../logger.js";
import {
  qmdStartupCollectionCheckTimeoutMs,
  qmdStartupCollectionCheckWithTimeout,
  type SearchCollectionState,
} from "./orchestrator-helpers.js";

export interface QmdStartupCollectionCheckResult {
  namespace: string;
  state: SearchCollectionState;
}

export interface StartupDiscovery<T> {
  value: T;
  complete: boolean;
}

export async function startupDiscoveryWithTimeout<T>(
  discover: () => Promise<T>,
  configuredFallback: T,
  timeoutMs = qmdStartupCollectionCheckTimeoutMs(),
): Promise<StartupDiscovery<T>> {
  let timer: NodeJS.Timeout | undefined;
  const fallback: StartupDiscovery<T> = {
    value: configuredFallback,
    complete: false,
  };
  const timeoutPromise = new Promise<StartupDiscovery<T>>((resolve) => {
    timer = setTimeout(() => {
      log.warn(
        `startup discovery timed out after ${timeoutMs}ms; using configured fallback fail-open`,
      );
      resolve(fallback);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(discover)
        .then((value) => ({ value, complete: true })),
      timeoutPromise,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function qmdStartupCollectionChecksWithTimeout(
  checks: readonly Promise<QmdStartupCollectionCheckResult>[],
  namespaces: readonly string[],
  timeoutMs = qmdStartupCollectionCheckTimeoutMs() + 1_000,
): Promise<QmdStartupCollectionCheckResult[]> {
  if (checks.length === 0) return [];
  const settled = new Map<string, QmdStartupCollectionCheckResult>();
  const trackedChecks = checks.map((check) => check.then((result) => {
    settled.set(result.namespace, result);
    return result;
  }));
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<QmdStartupCollectionCheckResult[]>((resolve) => {
    timer = setTimeout(() => {
      log.warn(
        `QMD startup collection check batch timed out after ${timeoutMs}ms; keeping search enabled fail-open`,
      );
      resolve(namespaces.map((namespace) =>
        settled.get(namespace) ?? { namespace, state: "unknown" as const },
      ));
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.all(trackedChecks), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Post-gate re-warm: re-run ensureCollection for the namespaces whose startup
 * check timed out to `unknown`, so a restart never leaves a cold/empty recall
 * window (issue #3800). Runs after the init gate opened, sequentially, each
 * check bounded by the same budget; a failing ensure stays `unknown`
 * (fail-open) and never blocks the remaining namespaces.
 */
export async function rewarmUnknownQmdCollections(
  namespaces: readonly string[],
  ensure: (
    namespace: string,
    checkSignal: AbortSignal,
  ) => Promise<SearchCollectionState>,
): Promise<QmdStartupCollectionCheckResult[]> {
  const results: QmdStartupCollectionCheckResult[] = [];
  for (const namespace of namespaces) {
    try {
      const controller = new AbortController();
      const state = await qmdStartupCollectionCheckWithTimeout(
        ensure(namespace, controller.signal),
        controller,
        namespace,
      );
      results.push({ namespace, state });
    } catch (err) {
      log.warn(
        `QMD post-gate re-warm for ${namespace} failed; keeping search enabled fail-open: ${err}`,
      );
      results.push({ namespace, state: "unknown" });
    }
  }
  return results;
}
