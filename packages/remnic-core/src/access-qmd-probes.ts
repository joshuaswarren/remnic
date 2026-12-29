/** Bounded QMD availability and collection probes behind `/health`. */

import type { EngramAccessQmdCollectionState } from "./access-health-types.js";
import type { Orchestrator } from "./orchestrator.js";

const QMD_PROBE_TIMEOUT_MS = 2_000;

export async function qmdCollectionState(
  qmd: Orchestrator["qmd"],
  searchBackend: string,
  qmdEnabled: boolean,
  collection: string,
): Promise<EngramAccessQmdCollectionState> {
  if (searchBackend !== "qmd" || !qmdEnabled) return "skipped";
  if (!qmd.isAvailable()) return "unknown";
  if (!qmd.checkCollection) return "skipped";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QMD_PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    return await qmd.checkCollection(collection, { signal: controller.signal });
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export async function qmdProbeAvailable(
  qmd: Orchestrator["qmd"] | undefined,
  searchBackend: string,
  qmdEnabled: boolean,
): Promise<boolean> {
  if (searchBackend !== "qmd" || !qmdEnabled || !qmd) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QMD_PROBE_TIMEOUT_MS);
  timer.unref?.();
  const aborted = Promise.withResolvers<boolean>();
  const onAbort = () => aborted.resolve(false);
  controller.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const probe = qmd.checkAvailability ? qmd.checkAvailability({ signal: controller.signal }) : qmd.probe();
    return await Promise.race([probe.catch(() => false), aborted.promise]);
  } finally {
    controller.signal.removeEventListener("abort", onAbort);
    clearTimeout(timer);
  }
}
