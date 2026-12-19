/**
 * Recall fast path (issue #14083): TTL-bounded in-memory cache for identical
 * resolved /engram/v1/recall envelopes. Extracted from access-http.ts for the
 * structural line-count ratchet (#1995).
 */
import { recordRecallAuditForTransportRecall } from "./access-audit.js";
import type { OperationContext } from "./access-boundary.js";
import type { RecallRequest } from "./access-schema.js";
import type { EngramAccessRecallResponse, EngramAccessService } from "./access-service.js";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import { INTERACTIVE_RECALL_MS } from "./orchestration/recall-interactive.js";
import { resolveRecallStateViewActive } from "./recall-state-view-admission.js";
import { resolveClientDeadlineAtMs } from "./recall-qos.js";
import type { ServerResponse } from "node:http";
import type { RecallDisclosure } from "./types.js";

const RECALL_FAST_PATH_MAX_ENTRIES = 128;

export type RecallFastPathCacheKeyParts = {
  recallEnvelope: RecallRequest;
  authenticatedPrincipal: string | null;
  sourceConnector: string | null;
};

export function recallFastPathTokenCapabilitiesKey(): string {
  const caps = tokenCapabilityStore.getStore();
  if (caps === undefined) return "legacy-unrestricted";
  const ops = caps.ops === undefined ? null : [...caps.ops].sort();
  const namespaces = caps.namespaces === undefined ? null : [...caps.namespaces].sort();
  return JSON.stringify({ version: caps.version, ops, namespaces });
}

export type RecallTransportEnvelopeOverlays = {
  disclosure?: RecallDisclosure;
  asOf?: string;
  tags?: string[];
  tagMatch?: RecallRequest["tagMatch"];
  includeLowConfidence: boolean;
  recallStateViews?: boolean;
};

/** Assemble the transport recall envelope (namespace + query overlays). */
export function buildRecallTransportEnvelope(
  body: RecallRequest,
  namespace: string | undefined,
  overlays: RecallTransportEnvelopeOverlays
) {
  const recallEnvelope: RecallRequest = { ...body, namespace };
  const stateViewActive = resolveRecallStateViewActive(
    { stateView: body.stateView },
    { recallStateViews: overlays.recallStateViews },
    body.query ?? "",
  );
  const interactiveRecall = !body.includeDebug && body.mode !== "graph_mode" && body.mode !== "no_recall"
    && !stateViewActive && body.topK !== 0;
  // Interactive HTTP contract: hard 130 ms ceiling (docs/api.md). graph_mode, includeDebug,
  // recallStateViews, or no_recall/topK=0 disable interactiveRecall and keep the client deadline.
  if (interactiveRecall) {
    const now = Date.now();
    const ceiling = now + INTERACTIVE_RECALL_MS;
    recallEnvelope.deadlineMs = Math.min(ceiling, resolveClientDeadlineAtMs(body.deadlineMs, now) ?? ceiling);
  }
  if (overlays.disclosure !== undefined) recallEnvelope.disclosure = overlays.disclosure;
  if (overlays.asOf !== undefined) recallEnvelope.asOf = overlays.asOf;
  if (overlays.tags !== undefined) recallEnvelope.tags = overlays.tags;
  if (overlays.tagMatch !== undefined) recallEnvelope.tagMatch = overlays.tagMatch;
  if (overlays.includeLowConfidence) recallEnvelope.includeLowConfidence = true;
  return { recallEnvelope, interactiveRecall };
}

export function buildRecallOperationContext(
  service: EngramAccessService,
  authenticatedPrincipal: string | undefined,
  sourceConnector: string | undefined,
  interactiveRecall: boolean,
  abortSignal?: AbortSignal
): OperationContext {
  const base = { service, authenticatedPrincipal, sourceConnector, interactiveRecall };
  return abortSignal === undefined ? base : { ...base, abortSignal };
}

/** Mirrors access-recall-surface session binding before a cache hit (#14083). */
export function applyRecallCodingContextForEnvelope(
  service: EngramAccessService,
  envelope: RecallRequest,
  authenticatedPrincipal: string | undefined
): void {
  if (envelope.codingContext === undefined || !envelope.sessionKey) return;
  service.setCodingContext({
    sessionKey: envelope.sessionKey,
    codingContext: envelope.codingContext,
    authenticatedPrincipal,
    remote: true,
  });
}

/** Unkeyed recalls under multi-tenant namespaces need cross-namespace budget accounting. */
export function recallRequestAllowsFastPath(request: RecallRequest, namespacesEnabled: boolean): boolean {
  if (request.includeDebug === true) return false;
  if (!namespacesEnabled) return true;
  if (request.mode === "no_recall") return true;
  return request.namespace !== undefined && request.namespace.length > 0;
}

export type RecallFastPathHttpResult =
  | { hit: true; result: EngramAccessRecallResponse }
  | { hit: false; result: EngramAccessRecallResponse };

/** Cached bodies omit per-call telemetry; re-apply the caller's trace id on hits. */
export function refreshRecallResponseForCacheHit(
  cached: EngramAccessRecallResponse,
  envelope: RecallRequest
): EngramAccessRecallResponse {
  const result: EngramAccessRecallResponse = { ...cached };
  delete result.latencyMs;
  delete result.timings;
  delete result.recordedAt;
  delete result.auditAnomalies;
  if (envelope.traceId !== undefined) result.traceId = envelope.traceId;
  else delete result.traceId;
  if (envelope.sessionKey !== undefined) result.sessionKey = envelope.sessionKey;
  else delete result.sessionKey;
  const snapshot = result.debug?.snapshot;
  if (snapshot) {
    const nextSnapshot = { ...snapshot };
    delete nextSnapshot.latencyMs;
    delete nextSnapshot.timings;
    if (envelope.traceId !== undefined) {
      nextSnapshot.traceId = envelope.traceId;
    }
    result.debug = { ...result.debug, snapshot: nextSnapshot };
  }
  return result;
}

/** A timeout is not evidence that the query has no matches. */
export function recallFastPathResultIsCacheable(result: EngramAccessRecallResponse): boolean {
  if (!result.retrievalFailure) return true;
  return result.count > 0 && /deadline_exceeded|timeout/i.test(result.retrievalFailure.detail ?? "");
}

/** Fast path when eligible; otherwise `result` from `runRecall` only. */
export async function recallWithOptionalFastPath(options: {
  recallFastPath: RecallFastPath;
  service: EngramAccessService;
  body: RecallRequest;
  recallEnvelope: RecallRequest;
  principal: string | undefined;
  connector: string | undefined;
  namespacesEnabled: boolean;
  runRecall: () => Promise<EngramAccessRecallResponse>;
  startedAtMs?: number;
}): Promise<RecallFastPathHttpResult> {
  const transportStartedAtMs = options.startedAtMs ?? Date.now();
  if (!recallRequestAllowsFastPath(options.body, options.namespacesEnabled)) {
    return { hit: false, result: await options.runRecall() };
  }
  const fastTurn = options.recallFastPath.beginHttpTurn({
    recallEnvelope: options.recallEnvelope,
    authenticatedPrincipal: options.principal ?? null,
    sourceConnector: options.connector ?? null,
  });
  if (fastTurn.cached !== undefined) {
    applyRecallCodingContextForEnvelope(options.service, options.recallEnvelope, options.principal);
    try {
      await options.service.attachInferredCodingContextForRecallHit(options.recallEnvelope.sessionKey, {
        cwd: options.recallEnvelope.cwd,
        projectTag: options.recallEnvelope.projectTag,
        authenticatedPrincipal: options.principal,
      });
    } catch {
      // Best-effort session-context bind; a cache hit must never fail on it.
    }
    const result = refreshRecallResponseForCacheHit(fastTurn.cached, options.recallEnvelope);
    const anomalies = await recordRecallAuditForTransportRecall(
      options.service.recallAuditAdapter(),
      {
        request: options.recallEnvelope,
        response: fastTurn.cached,
        authenticatedPrincipal: options.principal,
        latencyMs: Date.now() - transportStartedAtMs,
      },
    );
    if (anomalies !== undefined) result.auditAnomalies = anomalies;
    return { hit: true, result };
  }
  const result = await options.runRecall();
  if (recallFastPathResultIsCacheable(result)) {
    options.recallFastPath.storeIfCurrent(fastTurn.key, result, fastTurn.generation);
  }
  return { hit: false, result };
}

export async function respondAccessRecallWithFastPath(params: {
  recallFastPath: RecallFastPath;
  service: EngramAccessService;
  body: RecallRequest;
  recallEnvelope: RecallRequest;
  principal: string | undefined;
  connector: string | undefined;
  namespacesEnabled: boolean;
  res: ServerResponse;
  respondJson: (res: ServerResponse, status: number, payload: EngramAccessRecallResponse) => void;
  runRecall: () => Promise<EngramAccessRecallResponse>;
}): Promise<void> {
  const { hit, result } = await recallWithOptionalFastPath({
    recallFastPath: params.recallFastPath,
    service: params.service,
    body: params.body,
    recallEnvelope: params.recallEnvelope,
    principal: params.principal,
    connector: params.connector,
    namespacesEnabled: params.namespacesEnabled,
    startedAtMs: Date.now(),
    runRecall: params.runRecall,
  });
  setRecallFastPathResponseHeader(params.res, hit);
  params.respondJson(params.res, 200, result);
}

/**
 * Cache-key envelope: drop per-request noise that does not change recall
 * memory selection for the common chunk/section path (#14083 / #3836).
 *
 * `sessionKey` and `cwd` still affect raw disclosure, coding overlays, and
 * LCM read fallbacks — keep them in the key when those features are active.
 */
export function recallEnvelopeForCacheKey(envelope: RecallRequest): RecallRequest {
  const {
    deadlineMs: _deadlineMs,
    traceId: _traceId,
    sessionKey: _sessionKey,
    cwd: _cwd,
    ...rest
  } = envelope;
  void _deadlineMs;
  void _traceId;
  const keepSessionScoped =
    envelope.codingContext !== undefined ||
    envelope.disclosure === "raw" ||
    envelope.mode === "graph_mode";
  if (keepSessionScoped) {
    return { ...rest, sessionKey: envelope.sessionKey, cwd: envelope.cwd };
  }
  void _sessionKey;
  void _cwd;
  return rest;
}

export function buildRecallFastPathCacheKey(parts: RecallFastPathCacheKeyParts): string {
  return JSON.stringify({
    envelope: recallEnvelopeForCacheKey(parts.recallEnvelope),
    authenticatedPrincipal: parts.authenticatedPrincipal,
    sourceConnector: parts.sourceConnector,
    tokenCapabilities: recallFastPathTokenCapabilitiesKey(),
  });
}

export type RecallFastPathTurn = {
  key: string;
  generation: number;
  cached: EngramAccessRecallResponse | undefined;
};

export class RecallFastPath {
  private cache = new Map<string, { result: EngramAccessRecallResponse; expiresAtMs: number }>();
  private generation = 0;
  /** Default warm window for identical chunk recalls (hourly OMP/AGY probes). */
  private cacheTtlMs = 15_000;

  applyTtlOption(recallFastPathTtlMs?: number): void {
    if (recallFastPathTtlMs === undefined) return;
    if (recallFastPathTtlMs <= 0) {
      this.cacheTtlMs = Number.POSITIVE_INFINITY;
    } else {
      this.cacheTtlMs = recallFastPathTtlMs;
    }
  }

  get enabled(): boolean {
    return this.cacheTtlMs < Number.POSITIVE_INFINITY;
  }

  beginHttpTurn(parts: RecallFastPathCacheKeyParts): RecallFastPathTurn {
    const generation = this.generation;
    if (!this.enabled) {
      return { key: "", generation, cached: undefined };
    }
    const key = buildRecallFastPathCacheKey(parts);
    return { key, generation, cached: this.lookup(key) };
  }

  lookup(key: string): EngramAccessRecallResponse | undefined {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expiresAtMs <= Date.now()) return undefined;
    return hit.result;
  }

  storeIfCurrent(key: string, result: EngramAccessRecallResponse, generationAtRecallStart: number): void {
    if (!this.enabled) return;
    if (this.generation !== generationAtRecallStart) return;
    if (this.cache.size >= RECALL_FAST_PATH_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, {
      result,
      expiresAtMs: Date.now() + this.cacheTtlMs,
    });
  }

  /** Drop all fast-path entries (explicit corpus mutations). */
  invalidate(): void {
    this.cache.clear();
    this.generation += 1;
  }

  /** Invalidate after a mutation path that may partially commit before throwing. */
  async runDurableMutation<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } finally {
      this.invalidate();
    }
  }

  clear(): void {
    this.cache.clear();
  }
}

export function setRecallFastPathResponseHeader(
  res: { setHeader(name: string, value: string): void },
  hit: boolean,
): void {
  res.setHeader("x-engram-recall-fast-path", hit ? "hit" : "miss");
}
