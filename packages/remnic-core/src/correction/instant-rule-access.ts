/**
 * Thin orchestration glue for instant behavioral rule promotion across
 * live turn ingestion, memoryOutcome, and memoryFeedback (Breakthrough #1).
 *
 * Extracted into a dedicated sibling module so grandfathered orchestrator
 * files stay within their structural line ceilings.
 */
import { resolveRecallAuxiliaryCapabilities } from "../capabilities.js";
import { log } from "../logger.js";
import { canWriteNamespace, defaultNamespaceForPrincipal, resolvePrincipal } from "../namespaces/principal.js";
import type { StorageManager } from "../storage.js";
import type { BufferTurn, PluginConfig } from "../types.js";
import {
  detectInstantCorrectionRules,
  extractBehavioralRuleCandidate,
  promoteInstantBehavioralRule,
  type InstantRuleOriginKind,
} from "./instant-rule-promoter.js";

export async function promoteInstantRulesForLiveTurns(params: {
  turns: readonly BufferTurn[];
  config: PluginConfig;
  getStorage: (namespace?: string) => Promise<StorageManager>;
  dedup: Set<string>;
  sessionKey?: string;
  principal?: string;
  namespace?: string;
  isLiveSession: boolean;
}): Promise<void> {
  if (!params.isLiveSession) return;
  if (!resolveRecallAuxiliaryCapabilities(params.config).correction) return;
  try {
    const candidates = detectInstantCorrectionRules(
      params.turns.map((t) => ({ role: t.role, content: t.content })),
    );
    if (candidates.length === 0) return;

    const principal = params.principal || resolvePrincipal(params.sessionKey, params.config);
    const targetNamespace =
      params.namespace && params.namespace.length > 0
        ? params.namespace
        : defaultNamespaceForPrincipal(principal, params.config);
    if (!canWriteNamespace(principal, targetNamespace, params.config)) return;

    const storage = await params.getStorage(targetNamespace);
    for (const candidate of candidates) {
      const dedupKey = `instant-rule::${targetNamespace}::${candidate.canonicalKey}`;
      if (params.dedup.has(dedupKey)) continue;
      const promoted = await promoteInstantBehavioralRule(storage, {
        candidate,
        sessionKey: params.sessionKey,
        origin: "user-correction",
      });
      if (promoted.action !== "skipped") params.dedup.add(dedupKey);
    }
  } catch (err) {
    log.debug(
      `instant-rule-promoter: live turn promotion failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function tryPromoteInstantRuleFromSignal(params: {
  text: string | undefined;
  kind: InstantRuleOriginKind;
  tag: string;
  origin: string;
  sourceMemoryId?: string;
  sessionKey?: string;
  resolveStorage: () => Promise<StorageManager>;
}): Promise<string | undefined> {
  const cleaned = params.text?.trim() ?? "";
  if (cleaned.length === 0) return undefined;
  try {
    const candidate = extractBehavioralRuleCandidate({
      text: cleaned,
      kind: params.kind,
      tags: [params.tag],
    });
    if (!candidate) return undefined;
    const storage = await params.resolveStorage();
    const res = await promoteInstantBehavioralRule(storage, {
      candidate,
      sourceMemoryId: params.sourceMemoryId || undefined,
      sessionKey: params.sessionKey,
      origin: params.origin,
    });
    return res.memoryId;
  } catch (err) {
    log.debug(
      `instant-rule-promoter: signal promotion failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}
