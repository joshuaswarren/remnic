/**
 * Recall fast path (issue #14083): TTL-bounded in-memory cache for identical
 * resolved /engram/v1/recall envelopes. Extracted from access-http.ts for the
 * structural line-count ratchet (#1995).
 */
import { recordRecallAuditForTransportRecall } from "./access-audit.js";
import type { OperationContext } from "./access-boundary.js";
import type { RecallRequest } from "./access-schema.js";
import type { EngramAccessRecallResponse, EngramAccessService } from "./access-service.js";
import { MEMORY_CONTEXT_UNAVAILABLE_NOTE } from "./recall-context-composition.js";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import { resolveInteractiveBudgetCeilingMs } from "./orchestration/recall-interactive.js";
import { resolveRecallStateViewActive } from "./recall-state-view-admission.js";
import { recallCacheEpoch } from "./qmd-recall-cache.js";
import { resolveClientDeadlineAtMs } from "./recall-qos.js";
import type { ServerResponse } from "node:http";
import { resolvePrincipal } from "./namespaces/principal.js";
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
  asOfTs?: string;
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
  // Interactive HTTP contract: ceiling = REMNIC_RECALL_QMD_MS + REMNIC_RECALL_LOCAL_READ_MS
  // (650 ms default, floored at 130 ms; docs/api.md). graph_mode, includeDebug,
  // recallStateViews, or no_recall/topK=0 disable interactiveRecall and keep the client deadline.
  if (interactiveRecall) {
    const now = Date.now();
    // The QMD budget must fit inside the interactive ceiling or the entry
    // abort kills the very search the budget was raised for (#3843 live
    // regression: real hybrid search takes 44-160 ms vs the old 30 ms).
    const ceiling = now + resolveInteractiveBudgetCeilingMs();
    recallEnvelope.deadlineMs = Math.min(ceiling, resolveClientDeadlineAtMs(body.deadlineMs, now) ?? ceiling);
  }
  if (overlays.disclosure !== undefined) recallEnvelope.disclosure = overlays.disclosure;
  if (overlays.asOf !== undefined) recallEnvelope.asOf = overlays.asOf;
  if (overlays.asOfTs !== undefined) recallEnvelope.asOfTs = overlays.asOfTs;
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
export function recallRequestAllowsFastPath(
  request: RecallRequest,
  namespacesEnabled: boolean,
  watercoolerEnabled?: boolean
): boolean {
  if (request.includeDebug === true) return false;
  // A holdout response belongs to one session and a watercooler response to
  // one caller's token; the cache key holds neither (Workbook #363, G27).
  // G19 wires the watercooler into every recall, so the deployment flag
  // disqualifies the shared cache exactly like a per-call opt-in.
  if (request.holdoutRate !== undefined || request.watercooler === true || watercoolerEnabled === true) return false;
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
  if (result.retrievalFailure === undefined) return true;
  const { reason, detail } = result.retrievalFailure;
  if (reason !== "backend_unavailable") return false;
  // Only backend deadline classifications are stable across callers: a bare
  // "timeout" detail is the request-local admission/queue/shared-flight
  // deadline response, and the key omits deadlineMs, so caching it would serve
  // an empty degradation to callers with a longer deadline for the full TTL.
  return /deadline_exceeded|daemon_timeout/i.test(detail ?? "");
}

/** Degraded entries that carry no recalled payload may cross SELECTIVE
 * invalidation (unrelated observe/archive lanes). Anything with results,
 * memory ids, a nonzero count, or context text outside the canonical
 * missing-memory diagnostic is corpus-dependent and must not. */
export function recallFastPathDegradedIsContentIndependent(result: EngramAccessRecallResponse): boolean {
  if (result.retrievalFailure === undefined || !recallFastPathResultIsCacheable(result)) return false;
  if (
    (result.count ?? 0) !== 0 ||
    (result.memoryIds?.length ?? 0) !== 0 ||
    (result.results?.length ?? 0) !== 0
  ) {
    return false;
  }
  // Check both context representations: lookup returns the whole response,
  // so a nonempty top-level context is just as corpus-bearing as a nonempty
  // composition.context — neither may hide behind an empty twin.
  const composition = result.contextComposition;
  const context = (result.context ?? "").trim();
  const innerContext = (composition?.context ?? "").trim();
  const footer = (composition?.footer ?? "").trim();
  if (context.length === 0 && innerContext.length === 0) return footer.length === 0;
  // The one nonempty shape safe to preserve is the canonical missing-memory
  // note — a fixed diagnostic string, never corpus-derived.
  return (
    composition !== undefined &&
    innerContext === MEMORY_CONTEXT_UNAVAILABLE_NOTE &&
    (context.length === 0 || context === MEMORY_CONTEXT_UNAVAILABLE_NOTE) &&
    footer.length === 0 &&
    composition.degradation?.state === "missing" &&
    composition.degradation.reason === "backend-unavailable"
  );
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
  watercoolerEnabled?: boolean;
  runRecall: () => Promise<EngramAccessRecallResponse>;
  startedAtMs?: number;
}): Promise<RecallFastPathHttpResult> {
  const transportStartedAtMs = options.startedAtMs ?? Date.now();
  if (!recallRequestAllowsFastPath(options.body, options.namespacesEnabled, options.watercoolerEnabled)) {
    return { hit: false, result: await options.runRecall() };
  }
  const fastTurn = options.recallFastPath.beginHttpTurn({
    recallEnvelope: options.recallEnvelope,
    // The key drops sessionKey, so without a transport principal two sessions
    // with different derived principals would share one entry and skip the
    // cold-path namespace gate. Key on the principal the cold path gates with.
    authenticatedPrincipal:
      options.principal ?? resolvePrincipal(options.recallEnvelope.sessionKey, options.service.configRef) ?? null,
    sourceConnector: options.connector ?? null,
  });
  if (fastTurn.cached !== undefined) {
    applyRecallCodingContextForEnvelope(options.service, options.recallEnvelope, options.principal);
    // codingContext === null is an explicit clear; inferring over it would
    // re-bind the project the caller just removed. Infer only when absent.
    if (options.recallEnvelope.codingContext === undefined) {
      try {
        await options.service.attachInferredCodingContextForRecallHit(options.recallEnvelope.sessionKey, {
          cwd: options.recallEnvelope.cwd,
          projectTag: options.recallEnvelope.projectTag,
          authenticatedPrincipal: options.principal,
        });
      } catch {
        // Best-effort session-context bind; a cache hit must never fail on it.
      }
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
  // An empty deadline miss is worth no TTL slot: caching it would hide a
  // backend recovery for the whole window. Payload-bearing degradations
  // (local matches while QMD stalls) still cache — they carry real value —
  // and content-dependent entries stay selective-invalidation evictable.
  if (recallFastPathResultIsCacheable(result) && !recallFastPathDegradedIsContentIndependent(result)) {
    options.recallFastPath.storeIfCurrent(fastTurn.key, result, fastTurn.generation, fastTurn.hardGeneration);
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
  watercoolerEnabled?: boolean;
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
    watercoolerEnabled: params.watercoolerEnabled,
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
  /** Hard-invalidation epoch at turn start; a result crossing one never stores. */
  hardGeneration: number;
  cached: EngramAccessRecallResponse | undefined;
};

export class RecallFastPath {
  private cache = new Map<string, { result: EngramAccessRecallResponse; expiresAtMs: number }>();
  private storageEpoch = recallCacheEpoch();
  private generation = 0;
  private hardGeneration = 0;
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

  // Storage writes may originate outside this HTTP server, including a second orchestrator.
  private syncStorageEpoch(): void {
    if (this.storageEpoch === recallCacheEpoch()) return;
    this.storageEpoch = recallCacheEpoch();
    this.invalidate();
  }

  beginHttpTurn(parts: RecallFastPathCacheKeyParts): RecallFastPathTurn {
    this.syncStorageEpoch();
    const generation = this.generation;
    const hardGeneration = this.hardGeneration;
    if (!this.enabled) {
      return { key: "", generation, hardGeneration, cached: undefined };
    }
    const key = buildRecallFastPathCacheKey(parts);
    return { key, generation, hardGeneration, cached: this.lookup(key) };
  }

  lookup(key: string): EngramAccessRecallResponse | undefined {
    this.syncStorageEpoch();
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    this.cache.delete(key);
    if (hit.expiresAtMs <= Date.now()) return undefined;
    this.cache.set(key, hit);
    return hit.result;
  }

  storeIfCurrent(
    key: string,
    result: EngramAccessRecallResponse,
    generationAtRecallStart: number,
    hardGenerationAtRecallStart: number = generationAtRecallStart,
  ): void {
    if (!this.enabled) return;
    this.syncStorageEpoch();
    // A recall that began before a FULL invalidation must never repopulate the
    // cache — memory_store's clear has to be absolute (#3841 review).
    if (this.hardGeneration !== hardGenerationAtRecallStart) return;
    const stableDegraded = recallFastPathDegradedIsContentIndependent(result);
    // A concurrent durable write invalidates mid-flight on a busy host (#3836). Skip
    // caching fresh successes that raced a mutation, but still memoize stable deadline
    // degradations so warm hourly probes are not starved by background observe lanes.
    if (!stableDegraded && this.generation !== generationAtRecallStart) return;
    this.cache.delete(key);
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
    this.hardGeneration += 1;
  }

  /**
   * Observe and other high-frequency writes invalidate every turn (#14083) but
   * stable deadline degradations are safe to memoize across unrelated lanes
   * (#3836). Evict successful entries only so warm hourly probes stay sub-2s.
   */
  invalidatePreservingStableDegraded(): void {
    for (const [key, entry] of this.cache) {
      const r = entry.result;
      if (recallFastPathDegradedIsContentIndependent(r)) continue;
      this.cache.delete(key);
    }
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
