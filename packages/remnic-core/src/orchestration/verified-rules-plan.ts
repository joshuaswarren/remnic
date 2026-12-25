import { resolveRecallAuxiliaryCapabilities } from "../capabilities.js";
import type { RecallInternalDeps } from "./recall-internal-deps.js";

export interface VerifiedRulesPlan {
  enabled: boolean;
  maxResults: number;
  /** Read only the rules directory; the verified view with source memories is off. */
  instantOnly: boolean;
  includeInstantRules: boolean;
}

/** Which rules a recall reads. Shared with the startup warm-up so both load the same view. */
export function resolveVerifiedRulesPlan(
  deps: Pick<RecallInternalDeps, "config" | "isRecallSectionEnabled" | "getRecallSectionNumber">,
): VerifiedRulesPlan {
  const auxiliary = resolveRecallAuxiliaryCapabilities(deps.config);
  const verified =
    auxiliary.semanticRuleVerification === true && deps.isRecallSectionEnabled("verified-rules", true);
  const includeInstantRules =
    auxiliary.correction === true && deps.isRecallSectionEnabled("instant-rules", true);
  return {
    enabled: verified || includeInstantRules,
    maxResults: deps.getRecallSectionNumber("verified-rules", "maxResults") ?? 3,
    instantOnly: !verified,
    includeInstantRules,
  };
}
