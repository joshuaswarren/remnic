/**
 * eval-contamination-boundary.ts — explicit eval-contamination boundary
 * filter for recall (WB #303, clean-room transfer of EXP-016).
 *
 * Ensures benchmark/eval ground-truth namespaces never leak into retrieved
 * recall context: any namespace registered as eval/benchmark ground truth
 * is excluded from recall results unless the request itself is an eval
 * request (a surfaced eval harness asking for its own fixture namespace).
 *
 * Shape (mirrors `cross-namespace-budget.ts`):
 * - Pure, in-process filter; no persistence, no I/O.
 * - Static string keys, no runtime mutation.
 * - Feature-flag default: filter ON (fail-closed — contamination is the
 *   failure mode), with an explicit `enabled: false` escape for tests.
 * - Matching is exact-namespace plus explicit prefix tokens; eval namespaces
 *   register themselves at config load, never inferred at recall time.
 */

import { normalizeNamespaceIdentity } from "./namespaces/identity.js";

/** A namespace registered as eval/benchmark ground truth. */
export interface EvalNamespaceRegistration {
  /** Exact namespace id, e.g. `eval_swe-bench-verified`. */
  namespace: string;
  /** Optional family prefix, e.g. `eval_` — all `eval_*` namespaces excluded. */
  familyPrefix?: string;
  /** Who registered it (for diagnostics only). */
  registeredBy?: string;
}

export interface EvalBoundaryConfig {
  /** Feature flag. Default true — the boundary is fail-closed. */
  enabled?: boolean;
  /** Registrations, normally built once from config at startup. */
  evalNamespaces: readonly EvalNamespaceRegistration[];
}

export interface RecallNamespaceRequest {
  /** Namespaces the recall would read. */
  namespaces: readonly string[];
  /**
   * True only when the caller is the eval/bench harness itself requesting
   * its own ground-truth namespace (explicit, opt-in, never inferred).
   */
  isEvalHarnessRequest?: boolean;
}

/** While the boundary is on, names are returned in normalized form (trimmed, NFC). */
export interface EvalBoundaryDecision {
  /** Namespaces allowed into the recall context. */
  allowed: string[];
  /** Namespaces dropped by the boundary. */
  excluded: string[];
  /** Stable reason ids for telemetry. */
  reasons: Array<{ namespace: string; reason: string }>;
}

/** Static prefix tokens any eval registration implies (fail-closed). */
const IMPLICIT_EVAL_PREFIXES: readonly string[] = ["eval_", "benchmark_", "ground_truth_"];

/** True when a namespace id is contaminated by an eval registration. */
export function isContaminatedNamespace(namespace: string, config: EvalBoundaryConfig): boolean {
  const id = normalizeNamespaceIdentity(namespace);
  for (const reg of config.evalNamespaces) {
    if (id === normalizeNamespaceIdentity(reg.namespace)) return true;
    const familyPrefix = normalizeNamespaceIdentity(reg.familyPrefix);
    if (familyPrefix && id.startsWith(familyPrefix)) return true;
  }
  return IMPLICIT_EVAL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * Filter recall namespaces through the eval-contamination boundary.
 * Deterministic: same input, same decision. Eval-harness requests skip the
 * filter only for exactly registered namespaces. A family prefix excludes
 * namespaces but never grants a harness access to them.
 */
export function applyEvalBoundary(
  request: RecallNamespaceRequest,
  config: EvalBoundaryConfig,
): EvalBoundaryDecision {
  const enabled = config.enabled ?? true;
  const allowed: string[] = [];
  const excluded: string[] = [];
  const reasons: EvalBoundaryDecision["reasons"] = [];

  for (const requested of request.namespaces) {
    if (!enabled) {
      allowed.push(requested);
      continue;
    }
    // Storage and search resolve names this way, so compare what they would read.
    const namespace = normalizeNamespaceIdentity(requested);
    if (
      request.isEvalHarnessRequest &&
      config.evalNamespaces.some((reg) => normalizeNamespaceIdentity(reg.namespace) === namespace)
    ) {
      allowed.push(namespace);
      continue;
    }
    if (isContaminatedNamespace(namespace, config)) {
      excluded.push(namespace);
      reasons.push({ namespace, reason: "eval_boundary_namespace_is_ground_truth" });
      continue;
    }
    allowed.push(namespace);
  }
  return { allowed, excluded, reasons };
}

/** Convenience: does any excluded namespace exist for this request? */
export function hasContaminationRisk(
  request: RecallNamespaceRequest,
  config: EvalBoundaryConfig,
): boolean {
  return applyEvalBoundary(request, config).excluded.length > 0;
}
