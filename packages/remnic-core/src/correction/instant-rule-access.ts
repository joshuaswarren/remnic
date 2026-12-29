/**
 * Thin orchestration glue for instant behavioral rule promotion across
 * live turn ingestion, buffered observe ingest, memoryOutcome, and
 * memoryFeedback (Breakthrough #1).
 *
 * Extracted into a dedicated sibling module so grandfathered orchestrator
 * files stay within their structural line ceilings.
 */
import { isAbortedAsrTurn } from "../buffer-turn-helpers.js";
import { resolveRecallAuxiliaryCapabilities } from "../capabilities.js";
import { log } from "../logger.js";
import { canWriteNamespace, defaultNamespaceForPrincipal, resolvePrincipal } from "../namespaces/principal.js";
import { humanAuthoredText } from "../source-tier.js";
import type { StorageManager } from "../storage.js";
import type { BufferTurn, PluginConfig } from "../types.js";
import {
  detectInstantCorrectionRules,
  extractBehavioralRuleCandidate,
  promoteInstantBehavioralRule,
  type InstantRuleOriginKind,
} from "./instant-rule-promoter.js";

export interface LiveTurnInstantRuleParams {
  turns: readonly BufferTurn[];
  config: PluginConfig;
  getStorage: (namespace?: string) => Promise<StorageManager>;
  dedup: Set<string>;
  sessionKey?: string;
  principal?: string;
  namespace?: string;
  isLiveSession: boolean;
  preAuthorizedTarget?: boolean;
}

export async function promoteInstantRulesForLiveTurns(
  params: LiveTurnInstantRuleParams,
): Promise<void> {
  if (!params.isLiveSession) return;
  if (!resolveRecallAuxiliaryCapabilities(params.config).correction) return;
  if (params.config.correctionCaptureMode !== "auto") return;
  try {
    // An aborted speech-to-text turn (Workbooks #272) is not something the user
    // committed to saying, so it is never a correction whatever its role.
    const userTurns = params.turns.filter((t) => t.role === "user" && !isAbortedAsrTurn(t));
    if (userTurns.length === 0) return;

    const principal = params.principal || resolvePrincipal(params.sessionKey, params.config);
    const targetNamespace =
      params.namespace && params.namespace.length > 0
        ? params.namespace
        : defaultNamespaceForPrincipal(principal, params.config);
    if (!params.preAuthorizedTarget && !canWriteNamespace(principal, targetNamespace, params.config)) return;

    let storage: StorageManager | undefined;
    for (const turn of userTurns) {
      const candidates = detectInstantCorrectionRules([{ role: turn.role, content: turn.content }]);
      if (candidates.length === 0) continue;
      if (!storage) {
        storage = await params.getStorage(targetNamespace);
      }
      const eventStamp = `${params.sessionKey ?? "live"}::${turn.timestamp ?? ""}`;
      for (const candidate of candidates) {
        // Scope dedup to source-event identity so the ingestion + extraction
        // double-pass on the same turn runs once, while independent repeat
        // corrections in later turns/sessions still reach rule reinforcement.
        const dedupKey = `instant-rule::${targetNamespace}::${eventStamp}::${candidate.canonicalKey}`;
        if (params.dedup.has(dedupKey)) continue;
        const promoted = await promoteInstantBehavioralRule(storage, {
          candidate,
          sessionKey: params.sessionKey,
          origin: "user-correction",
        });
        if (promoted.action !== "skipped") params.dedup.add(dedupKey);
      }
    }
  } catch (err) {
    log.debug(
      `instant-rule-promoter: live turn promotion failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface SignalInstantRuleParams {
  correctionEnabled: boolean;
  text: string | undefined;
  kind: InstantRuleOriginKind;
  tag: string;
  origin: string;
  sourceMemoryId?: string;
  sessionKey?: string;
  resolveStorage: () => Promise<StorageManager>;
}

export async function tryPromoteInstantRuleFromSignal(
  params: SignalInstantRuleParams,
): Promise<string | undefined> {
  if (!params.correctionEnabled) return undefined;
  const cleaned = humanAuthoredText(params.text ?? "").trim();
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
    return res.action === "skipped" ? undefined : res.memoryId;
  } catch (err) {
    log.debug(
      `instant-rule-promoter: signal promotion failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}
