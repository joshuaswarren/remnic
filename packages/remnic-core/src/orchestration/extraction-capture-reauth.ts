import { bufferTurnsEqual } from "../buffer-turn-helpers.js";
import { resolveNamespaceCapabilities } from "../capabilities.js";
import { combineNamespaces, resolveCodingNamespaceOverlay } from "../coding/coding-namespace.js";
import { canWriteNamespace, defaultNamespaceForPrincipal, resolvePrincipal } from "../namespaces/principal.js";
import type { ResolvedScopeProfilePlan } from "../namespaces/scope-profiles.js";
import { hasExplicitNamespacePolicy, resolveScopeProfilePlan } from "../namespaces/scope-profiles.js";
import type { BufferTurn, PluginConfig } from "../types.js";

/**
 * Inputs for the shared accepted-capture / replay re-authorization boundary
 * (#3251 + COS-825): live-buffer intersection for accepted captures,
 * current-policy re-authorization for both, and the scope-profile identity
 * check for replayed groups.
 */
export interface CaptureReauthInputs {
  config: PluginConfig;
  /** Live-buffer read for the session this task drains. */
  getBufferTurns: (bufferKey: string) => BufferTurn[];
  bufferKey: string;
  effectiveTurns: BufferTurn[];
  scopeProfileWritePlan: ResolvedScopeProfilePlan | null | undefined;
  principalOverride: string | undefined;
  failOnExtractionFailure: boolean;
}

export type CaptureReauthResult =
  | { kind: "deliver"; error?: Error; skipReason?: string }
  | {
      kind: "proceed";
      effectiveTurns: BufferTurn[];
      effectiveScopePlan: ResolvedScopeProfilePlan | null | undefined;
    };

/**
 * Re-authorize pinned accepted captures and replayed skipped turns against
 * CURRENT policy: a grant or scope profile revoked after capture refuses
 * (policySkipError when the caller demands failure) instead of extracting
 * into a destination the principal or profile may no longer write.
 */
export function reauthorizeCaptureTurns(inputs: CaptureReauthInputs): CaptureReauthResult {
  const deps = inputs;
  const bufferKey = deps.bufferKey;
  let effectiveTurns = deps.effectiveTurns;
  let effectiveScopePlan = deps.scopeProfileWritePlan;
  const isAccepted = effectiveTurns.some((turn) => turn.acceptedCapture === true);
  // COS-825 replay: recovered skipped turns were deliberately excluded
  // from buffer admission, so a live-buffer intersection would come
  // back empty and settle as already_drained — marking an unextracted
  // turn complete. Replay re-authorization runs WITHOUT the
  // intersection (review).
  const isReplay = effectiveTurns.some((turn) => turn.replayCapture === true);
  if (isAccepted && !isReplay) {
    const liveTurns = deps
      .getBufferTurns(deps.bufferKey)
      .filter((live) => effectiveTurns.some((snapshotted) => bufferTurnsEqual(live, snapshotted)));
    if (liveTurns.length === 0) {
      return { kind: "deliver", skipReason: "already_drained" };
    }
    effectiveTurns = liveTurns;
  }
  if (isAccepted || isReplay) {
    // Pinned-namespace guard (#3251): if namespaces are now DISABLED, a
    // non-default pinned namespace can no longer be honored as a
    // separate store — skip + preserve rather than silently flattening
    // the capture into the default store.
    const namespacesOn = resolveNamespaceCapabilities(deps.config).namespaces === true;
    const acceptedTurn = effectiveTurns.find((turn) => turn.acceptedCapture === true || turn.replayCapture === true);
    const pinnedNamespace = acceptedTurn?.writeNamespaceOverride;
    // #3251: policy-preserving skips reject when the caller demands
    // failure (forceflush) so retained cleanup never deletes preserved
    // captures; background triggers soft-skip and keep the data.
    const policySkipError = (reason: string): Error | undefined =>
      deps.failOnExtractionFailure ? new Error(`accepted capture preserved: ${reason} (${deps.bufferKey})`) : undefined;
    if (!namespacesOn && pinnedNamespace !== undefined && pinnedNamespace !== deps.config.defaultNamespace) {
      const err = policySkipError("pinned_namespace_unavailable");
      if (err) return { kind: "deliver", error: err };
      return { kind: "deliver", skipReason: "pinned_namespace_unavailable" };
    }
    // Current-policy write re-auth for pinned namespaces (#3251): the
    // grant at capture time may have been revoked. Project-derived
    // namespaces honor native base-inheritance (never blanket
    // canWriteNamespace on the combined name); explicit-policy and
    // default pins re-check directly — default may be revoked too.
    const firstSessionKey = effectiveTurns[0]?.sessionKey ?? "";
    const principal =
      deps.principalOverride !== undefined && deps.principalOverride.length > 0
        ? deps.principalOverride
        : resolvePrincipal(firstSessionKey, deps.config);
    // COS-825 replay: resolve the scope profile BEFORE the namespace ACLs —
    // a profile can grant an implicit namespace that no plain ACL backs, so
    // the fresh resolution (identity-checked against the recorded capture
    // triple) authorizes the pinned destination instead of
    // canWriteNamespace (review).
    if (isReplay) {
      const originalContext = acceptedTurn?.codingContext ?? null;
      const codingOverlay = originalContext
        ? resolveCodingNamespaceOverlay(originalContext, deps.config.codingMode, deps.config.defaultNamespace)
        : null;
      const fresh = resolveScopeProfilePlan({
        config: deps.config,
        principal,
        codingContext: originalContext,
        codingOverlay,
      });
      if (fresh) {
        const recorded = acceptedTurn?.scopeProfileIdentity;
        const identityHolds =
          recorded === undefined ||
          (recorded.profileId === fresh.profileId &&
            recorded.writeLayer === fresh.writeLayer &&
            recorded.writeNamespace === fresh.writeNamespace);
        if (!identityHolds) {
          const err = policySkipError("scope_profile_revoked");
          if (err) return { kind: "deliver", error: err };
          return { kind: "deliver", skipReason: "scope_profile_revoked" };
        }
        effectiveScopePlan = fresh;
      } else if (acceptedTurn?.scopeProfileIdentity !== undefined) {
        // A recorded profile that NO LONGER RESOLVES (removed or renamed)
        // must refuse too — proceeding without a plan would drop the
        // scope-profile protection entirely.
        const err = policySkipError("scope_profile_revoked");
        if (err) return { kind: "deliver", error: err };
        return { kind: "deliver", skipReason: "scope_profile_revoked" };
      }
    }
    const replayProfileAuthorized =
      isReplay &&
      effectiveScopePlan !== undefined &&
      effectiveScopePlan !== null &&
      pinnedNamespace !== undefined &&
      effectiveScopePlan.writeNamespace === pinnedNamespace;
    if (!namespacesOn && pinnedNamespace !== undefined && pinnedNamespace !== deps.config.defaultNamespace) {
      const err = policySkipError("pinned_namespace_unavailable");
      if (err) return { kind: "deliver", error: err };
      return { kind: "deliver", skipReason: "pinned_namespace_unavailable" };
    }
    // A fresh profile plan only waives the ACL check when it writes to the
    // SAME namespace the capture pinned; otherwise the pinned destination is
    // still subject to its own grant re-check (review: a plan authorizing a
    // different namespace must not launder a revoked pin).
    const planCoversPin =
      effectiveScopePlan != null &&
      (isAccepted || (pinnedNamespace !== undefined && effectiveScopePlan.writeNamespace === pinnedNamespace));
    if (namespacesOn && pinnedNamespace !== undefined && !planCoversPin) {
      const originalContext = acceptedTurn?.codingContext ?? null;
      const overlay = originalContext
        ? resolveCodingNamespaceOverlay(originalContext, deps.config.codingMode, deps.config.defaultNamespace)
        : null;
      const baseNamespace = defaultNamespaceForPrincipal(principal, deps.config);
      const projectNamespace =
        overlay && deps.config.codingMode ? combineNamespaces(baseNamespace, overlay.namespace) : undefined;
      const writeAuthorized =
        projectNamespace === pinnedNamespace
          ? hasExplicitNamespacePolicy(pinnedNamespace, deps.config)
            ? canWriteNamespace(principal, pinnedNamespace, deps.config)
            : canWriteNamespace(principal, baseNamespace, deps.config)
          : canWriteNamespace(principal, pinnedNamespace, deps.config);
      if (!writeAuthorized) {
        const err = policySkipError("namespace_write_revoked");
        if (err) return { kind: "deliver", error: err };
        return { kind: "deliver", skipReason: "namespace_write_revoked" };
      }
    }
    if (effectiveScopePlan && !isReplay) {
      // #3251: re-resolve with the ORIGINAL coding binding (stored
      // natively on the turn) so project-scoped captures re-authorize
      // against CURRENT policy without losing their project identity.
      const originalContext = acceptedTurn?.codingContext ?? null;
      const codingOverlay = originalContext
        ? resolveCodingNamespaceOverlay(originalContext, deps.config.codingMode, deps.config.defaultNamespace)
        : null;
      const fresh = resolveScopeProfilePlan({
        config: deps.config,
        principal,
        codingContext: originalContext,
        codingOverlay,
      });
      const identityHolds =
        fresh !== null &&
        fresh.profileId === effectiveScopePlan.profileId &&
        fresh.writeLayer === effectiveScopePlan.writeLayer &&
        fresh.writeNamespace === effectiveScopePlan.writeNamespace;
      if (!identityHolds) {
        const err = policySkipError("scope_profile_revoked");
        if (err) return { kind: "deliver", error: err };
        return { kind: "deliver", skipReason: "scope_profile_revoked" };
      }
      effectiveScopePlan = fresh;
    }
    if (!effectiveScopePlan && isReplay) {
      // COS-825 replay: no capture-time plan object survives in the
      // ledger, so re-resolve from CURRENT policy with the restored
      // coding binding and compare the recorded identity. Assigning
      // the fresh plan keeps the layer-writability check in
      // extraction-run active for replayed groups (review).
      const originalContext = acceptedTurn?.codingContext ?? null;
      const codingOverlay = originalContext
        ? resolveCodingNamespaceOverlay(originalContext, deps.config.codingMode, deps.config.defaultNamespace)
        : null;
      const fresh = resolveScopeProfilePlan({
        config: deps.config,
        principal,
        codingContext: originalContext,
        codingOverlay,
      });
      if (fresh) {
        const recorded = acceptedTurn?.scopeProfileIdentity;
        const identityHolds =
          recorded === undefined ||
          (recorded.profileId === fresh.profileId &&
            recorded.writeLayer === fresh.writeLayer &&
            recorded.writeNamespace === fresh.writeNamespace);
        if (!identityHolds) {
          const err = policySkipError("scope_profile_revoked");
          if (err) return { kind: "deliver", error: err };
          return { kind: "deliver", skipReason: "scope_profile_revoked" };
        }
        effectiveScopePlan = fresh;
      } else if (acceptedTurn?.scopeProfileIdentity !== undefined) {
        // Review: a recorded profile that NO LONGER RESOLVES (removed or
        // renamed) must refuse too — proceeding without a plan would drop
        // the scope-profile protection entirely.
        const err = policySkipError("scope_profile_revoked");
        if (err) return { kind: "deliver", error: err };
        return { kind: "deliver", skipReason: "scope_profile_revoked" };
      }
    }
  }
  return {
    kind: "proceed",
    effectiveTurns,
    effectiveScopePlan,
  };
}
