/**
 * Buffer → extract → persist coordinator (issue #1526, seam 15).
 * Owns runExtraction, shouldQueueExtraction, buildExtractionFingerprint,
 * normalizeExtractionFingerprintTurns and recordProcessedExtractionFingerprint.
 * The orchestrator delegates here and retains cross-subsystem routing,
 * persistence and post-write side effects via injected dependencies.
 * Extracted from orchestrator.ts without behavior changes.
 */

import { createHash } from "node:crypto";
import type { StorageManager } from "../index.js";
import { NamespaceStorageRouter } from "../namespaces/storage.js";
import type { ExtractionEngine } from "../extraction.js";
import type { SmartBuffer } from "../buffer.js";
import type { ThreadingManager } from "../threading.js";
import type { BoxBuilder } from "../boxes.js";
import { resolvePrincipal, defaultNamespaceForPrincipal } from "../namespaces/principal.js";
import { resolveScopeProfilePlan, type ResolvedScopeProfilePlan } from "../namespaces/scope-profiles.js";
import { resolveCodingNamespaceOverlay } from "../coding/coding-namespace.js";
import type { CodingContext } from "../types.js";
import { deriveExtractionOriginContext, type ExtractionSourceContext } from "./extraction-origin-context.js";
import {
  resolvePresentationCapabilities,
  resolveMemoryLifecycleCapabilities,
  type GraphConstructionCapabilitySet,
  type MemoryLifecycleCapabilitySet,
} from "../capabilities.js";
import { parseFlexibleIsoTimestamp } from "../utils/iso-timestamp.js";
import { tagPersistedMemories } from "../location/tagging.js";
import { log } from "../logger.js";
import { emitExtractionLlmFailureError, recordExtractionLlmFailure, recordExtractionLlmSuccess } from "../extraction-llm-health.js";
import type { PluginConfig, BufferTurn, ExtractionResult, MetaState, ExtractionFailureClass } from "../types.js";
import type { TierMigrationCycleSummary } from "../recall-state.js";

export interface ExtractionRunResult {
  status: "completed" | "skipped";
  reason?: string;
  persistedCount: number;
  durableOutputCount: number;
  postPersistMetadataFailed?: boolean;
  retainedBuffer?: boolean; failureClass?: ExtractionFailureClass; // retained: the run left the window in the buffer for a retry (a recorded failure) of this class
}

export class ExtractionDeadlineError extends Error {
  readonly stage: string;

  constructor(stage: string) {
    super(`replay extraction deadline exceeded (${stage})`);
    this.name = "ExtractionDeadlineError";
    this.stage = stage;
  }
}

/** Dependencies injected by the orchestrator. All stable references or
 *  live accessors — lazy getters for anything tests reassign
 *  post-construction (buffer, extraction, storageRouter, threading). */
export interface ExtractionRunCoordinatorDeps {
  config: PluginConfig;
  getBuffer: () => SmartBuffer;
  getExtraction: () => Pick<ExtractionEngine, "extract">;
  getStorageRouter: () => Pick<NamespaceStorageRouter, "storageFor">;
  getThreading: () => Pick<ThreadingManager, "processTurn" | "updateThreadTitle">;

  persistExtraction: (
    result: ExtractionResult,
    storage: StorageManager,
    threadIdForExtraction?: string | null,
    sourceContext?: ExtractionSourceContext,
    baseNamespace?: string,
    scopeProfileWritePlan?: ResolvedScopeProfilePlan | null,
    sourceText?: string,
    graphCaps?: GraphConstructionCapabilitySet,
    lifecycleCaps?: MemoryLifecycleCapabilitySet
  ) => Promise<ExtractionPersistResult>;

  maybeCapturePassiveCorrections: (
    turns: readonly BufferTurn[],
    opts: {
      sessionKey: string;
      principal?: string;
      namespace: string;
      bufferKey: string;
      isLiveSession: boolean;
      abortSignal?: AbortSignal;
    }
  ) => Promise<void>;

  resolveSelfNamespace: (sessionKey?: string) => string;
  getCodingContextForSession: (sessionKey: string) => CodingContext | null;
  applyCodingNamespaceOverlay: (sessionKey: string, namespace: string) => string;
  boxBuilderFor: (storage: StorageManager) => Pick<BoxBuilder, "onExtraction">;
  appendPersistedThreadEpisodes: (threadId: string, ids: string[], pendingReviewIds: string[]) => Promise<void>;
  maybeScheduleConsolidation: (nonZero: boolean) => void;
  requestQmdMaintenance: () => void;
  runTierMigrationCycle: (
    storage: StorageManager,
    trigger: "extraction" | "maintenance" | "manual",
    options?: {
      dryRun?: boolean;
      limitOverride?: number;
      force?: boolean;
    }
  ) => Promise<TierMigrationCycleSummary>;
  recordProcessedExtractionFingerprint: (
    storage: StorageManager,
    fingerprint: string,
    preloadedMeta?: Awaited<ReturnType<StorageManager["loadMeta"]>>
  ) => Promise<void>;
  /**
   * Orchestrator-wide provider resilience state. Absent for a standalone
   * coordinator (own breaker); the orchestrator passes ITS breaker so every
   * isolated claim-backed drain accumulates failures toward the same
   * threshold and honors a foreground-opened breaker (review round).
   */
  providerBreaker?: ProviderCircuitBreaker;
  /** Orchestrator-owned stop signal, combined into every extraction run's
   *  abort signal: queued tasks never start and in-flight runs abort the
   *  moment destroy() begins. Absent for standalone coordinators (tests). */
  shutdownSignal?: AbortSignal;
  /** Test seam: how long a half-open probe may run before it counts as a
   *  provider failure. Defaults to HALF_OPEN_PROBE_TIMEOUT_MS (provider-breaker.ts). */
  halfOpenProbeTimeoutMs?: number;
}

// Recall/extraction abort helpers live in orchestrator-helpers.ts since
// #1526 seam 25; this file previously carried duplicate copies
// (AGENTS.md rule 8 — no duplicated helpers).
import { raceRecallAbort, throwIfRecallAborted } from "./orchestrator-helpers.js";
import {
  capExtractionRetryStateEntries,
  combineExtractionAbortSignals,
  commitEmptySuccessExtraction,
  computeExtractionRetryNextEligibleMs,
  countRequestedDurableOutputs,
  deriveSourceConnector,
  deriveTopicsFromExtraction, emptyExtractionResult,
  extractionFailureLongParks,
  runExtractionPostPersist,
  runExtractionPostPersistBestEffort,
  EXTRACTION_RETRY_STATE_MAX_ENTRIES,
} from "./extraction-run-helpers.js";
import type { ExtractionResilienceStatus, ExtractionRetryStateEntry } from "./extraction-run-helpers.js";
import type { ExtractionPersistResult } from "./extraction-persist.js";
import { ProviderCircuitBreaker, type ProbeOwnerToken } from "./provider-breaker.js";
import { probeTimedOutResult, startProbeDeadline } from "./probe-deadline.js";

export {
  capExtractionRetryStateEntries,
  computeExtractionRetryNextEligibleMs,
  deriveSourceConnector,
  deriveTopicsFromExtraction,
};
export type { ExtractionResilienceStatus };

/**
 * Coordinates the extraction run pipeline. Holds the dedupe fingerprint
 * cache (`recentExtractionFingerprints`) and delegates all side effects
 * to injected orchestrator methods.
 */
export class ExtractionRunCoordinator {
  private readonly recentExtractionFingerprints = new Map<string, number>();
  // Per-fingerprint extraction retry/backoff state (extraction hot-loop
  // hardening). Outer key = namespace, inner key = fingerprint. Hydrated lazily
  // from namespace-scoped meta so the hot path is a Map lookup; persisted back
  // to meta on change (restart-safe, cross-process coherent via the shared
  // meta.json). The breaker below is intentionally per-process in-memory
  // (mirrors local-llm.cooldownUntilMs); a restart clears it but the persisted
  // backoff still throttles, so a restart can't resurrect the hot loop.
  private readonly extractionRetryState = new Map<string, Map<string, ExtractionRetryStateEntry>>();
  private readonly hydratedRetryNamespaces = new Set<string>();
  private readonly providerBreaker: ProviderCircuitBreaker;

  constructor(private readonly deps: ExtractionRunCoordinatorDeps) {
    this.providerBreaker = deps.providerBreaker ?? new ProviderCircuitBreaker();
  }

  private get config(): PluginConfig {
    return this.deps.config;
  }

  // -------------------------------------------------------------------------
  // Source-valid-at helpers (moved from orchestrator.ts module scope)
  // -------------------------------------------------------------------------

  private latestSourceValidAtFromTurns(turns: readonly BufferTurn[]): string | undefined {
    let latestMs: number | null = null;
    for (const turn of turns) {
      if (turn.extractionContextOnly === true) continue;
      if (typeof turn.sourceValidAt !== "string") continue;
      const parsed = parseFlexibleIsoTimestamp(turn.sourceValidAt.trim());
      if (parsed === null) continue;
      if (latestMs === null || parsed > latestMs) {
        latestMs = parsed;
      }
    }
    return latestMs === null ? undefined : new Date(latestMs).toISOString();
  }

  // -------------------------------------------------------------------------
  // Extraction dedupe fingerprint helpers
  // -------------------------------------------------------------------------

  normalizeExtractionFingerprintTurns(turns: BufferTurn[]): string[] {
    if (!Array.isArray(turns) || turns.length === 0) return [];
    return turns
      .filter((turn) => turn.role === "user" || turn.role === "assistant")
      .map((turn) => {
        if (typeof turn.turnFingerprint === "string" && turn.turnFingerprint.length > 0) {
          return `fp:${turn.turnFingerprint}`;
        }
        return `${turn.role}:${(turn.content ?? "").replace(/\s+/g, " ").trim().slice(0, this.config.extractionMaxTurnChars)}`;
      })
      .filter((value) => value.length > 0);
  }

  buildExtractionFingerprint(turns: BufferTurn[], bufferKey: string): string | null {
    const normalized = this.normalizeExtractionFingerprintTurns(turns).join("\n");
    if (!normalized) return null;
    return createHash("sha256").update(`${bufferKey}\n${normalized}`).digest("hex");
  }

  shouldQueueExtraction(turns: BufferTurn[], options: { commit?: boolean; bufferKey?: string } = {}): boolean {
    const lifecycleCaps = resolveMemoryLifecycleCapabilities(this.config);
    if (!lifecycleCaps.extractionDedupe) return true;
    if (!Array.isArray(turns) || turns.length === 0) return false;

    const bufferKey = options.bufferKey ?? turns[0]?.sessionKey ?? "default";
    const fingerprint = this.buildExtractionFingerprint(turns, bufferKey);
    if (!fingerprint) return false;
    const now = Date.now();
    const seenAt = this.recentExtractionFingerprints.get(fingerprint);
    if (seenAt && now - seenAt < this.config.extractionDedupeWindowMs) {
      log.debug("extraction dedupe: skipped duplicate buffered turn set");
      return false;
    }

    if (options.commit !== false) {
      this.recentExtractionFingerprints.set(fingerprint, now);
    }
    // Keep this cache bounded to avoid unbounded growth.
    if (options.commit !== false && this.recentExtractionFingerprints.size > 200) {
      const entries = Array.from(this.recentExtractionFingerprints.entries()).sort((a, b) => a[1] - b[1]);
      for (const [key] of entries.slice(0, entries.length - 200)) {
        this.recentExtractionFingerprints.delete(key);
      }
    }

    return true;
  }

  // -------------------------------------------------------------------------
  // Processed-fingerprint recording
  // -------------------------------------------------------------------------

  async recordProcessedExtractionFingerprint(
    storage: StorageManager,
    fingerprint: string,
    preloadedMeta?: Awaited<ReturnType<StorageManager["loadMeta"]>>
  ): Promise<void> {
    const meta = preloadedMeta ?? (await storage.loadMeta());
    const observedAt = new Date().toISOString();
    const seen = new Map(
      (meta.processedExtractionFingerprints ?? []).map((entry) => [entry.fingerprint, entry.observedAt])
    );
    seen.set(fingerprint, observedAt);
    meta.processedExtractionFingerprints = Array.from(seen.entries())
      .map(([value, at]) => ({ fingerprint: value, observedAt: at }))
      .sort((left, right) => left.observedAt.localeCompare(right.observedAt))
      .slice(-500);
    if (!preloadedMeta) {
      await storage.saveMeta(meta);
    }
  }

  // -------------------------------------------------------------------------
  // Extraction retry/backoff + circuit breaker (extraction hot-loop hardening)
  // -------------------------------------------------------------------------

  /** Lazily hydrate the in-memory retry-state mirror for a namespace from meta.
   *  One-time per namespace per coordinator; the hot path is then a Map lookup.
   *  Cross-process coherence: a fresh coordinator hydrates from the shared
   *  meta.json, so a failure persisted by another process is honored here. */
  private hydrateRetryStateFromMeta(namespace: string, meta: MetaState): void {
    if (this.hydratedRetryNamespaces.has(namespace)) return;
    this.hydratedRetryNamespaces.add(namespace);
    const nsMap = this.extractionRetryState.get(namespace) ?? new Map<string, ExtractionRetryStateEntry>();
    for (const entry of meta.extractionRetryState ?? []) {
      const nextEligibleAtMs = Date.parse(entry.nextEligibleAt);
      const firstFailedAtMs = Date.parse(entry.firstFailedAt);
      nsMap.set(entry.fingerprint, {
        attempts: entry.attempts,
        nextEligibleAtMs: Number.isFinite(nextEligibleAtMs) ? nextEligibleAtMs : 0,
        firstFailedAtMs: Number.isFinite(firstFailedAtMs) ? firstFailedAtMs : Date.now(),
        lastFailureClass: entry.lastFailureClass,
      });
    }
    this.extractionRetryState.set(namespace, nsMap);
  }

  /** Rebuild `meta.extractionRetryState` from the in-memory namespace mirror,
   *  bounded to the newest entries, and prune the mirror to match. */
  private persistRetryStateToMeta(namespace: string, meta: MetaState): void {
    const nsMap = this.extractionRetryState.get(namespace);
    const entries = nsMap
      ? Array.from(nsMap.entries()).map(([fingerprint, st]) => ({
          fingerprint,
          attempts: st.attempts,
          nextEligibleAt: new Date(st.nextEligibleAtMs).toISOString(),
          firstFailedAt: new Date(st.firstFailedAtMs).toISOString(),
          lastFailureClass: st.lastFailureClass,
        }))
      : [];
    const capped = capExtractionRetryStateEntries(entries, EXTRACTION_RETRY_STATE_MAX_ENTRIES);
    meta.extractionRetryState = capped;
    if (nsMap && capped.length < nsMap.size) {
      const kept = new Set(capped.map((e) => e.fingerprint));
      for (const key of Array.from(nsMap.keys())) {
        if (!kept.has(key)) nsMap.delete(key);
      }
    }
  }
  /** Record an extraction failure into per-fingerprint backoff state + breaker, persisting to namespace meta. Fail-open. */
  private async recordExtractionFailure(
    namespace: string,
    fingerprint: string,
    cls: ExtractionFailureClass,
    meta: MetaState,
    now: number,
    probeToken?: ProbeOwnerToken,
  ): Promise<void> {
    try {
      this.hydrateRetryStateFromMeta(namespace, meta);
      this.applyExtractionFailureToMemory(namespace, fingerprint, cls, now, probeToken);
      this.persistRetryStateToMeta(namespace, meta);
      // The caller's storage.updateMeta persists this — saving here would write the same file twice.
    } catch (err) {
      // Fail-open: recording failure state must never crash observe/recall.
      log.warn("runExtraction: failed to record extraction retry state (non-fatal)", err);
    }
  }

  /** Failure backoff into the in-memory mirror + breaker WITHOUT touching meta — the fallback
   *  when the locked meta write cannot run: the retry gate reads this mirror, so it stays shut. */
  private applyExtractionFailureToMemory(
    namespace: string,
    fingerprint: string,
    cls: ExtractionFailureClass,
    now: number,
    probeToken?: ProbeOwnerToken,
  ): void {
    const nsMap = this.extractionRetryState.get(namespace) ?? new Map<string, ExtractionRetryStateEntry>();
    const prev = nsMap.get(fingerprint);
    const attempts = (prev?.attempts ?? 0) + 1;
    const firstFailedAtMs = prev?.firstFailedAtMs ?? now;
    // output_truncated or parse_empty past its cap → long-park; the window survives a raised ceiling (#3521).
    const nextEligibleAtMs = extractionFailureLongParks(cls, attempts, this.config.extractionParseEmptyMaxAttempts)
      ? now + Math.max(0, this.config.extractionRetryMaxBackoffMs)
      : computeExtractionRetryNextEligibleMs(
          attempts,
          this.config.extractionRetryScheduleMs,
          this.config.extractionRetryMaxBackoffMs,
          this.config.extractionRetryJitterRatio,
          now,
        );
    nsMap.set(fingerprint, { attempts, nextEligibleAtMs, firstFailedAtMs, lastFailureClass: cls });
    this.extractionRetryState.set(namespace, nsMap);
    this.providerBreaker.failure(cls, now, {
      failureThreshold: this.config.extractionBreakerFailureThreshold,
      cooldownMs: this.config.extractionBreakerCooldownMs,
      authCooldownMs: this.config.extractionBreakerAuthCooldownMs,
    }, probeToken);
  }

  /** Delete a fingerprint's retry entry from the mirror + meta. Returns whether
   *  meta changed (so the caller can decide to persist). Does not touch the
   *  breaker — callers pair this with `resetProviderBreakerOnSuccess`. */
  private clearExtractionRetryEntry(namespace: string, fingerprint: string, meta: MetaState): boolean {
    const nsMap = this.extractionRetryState.get(namespace);
    if (!nsMap?.has(fingerprint)) return false;
    nsMap.delete(fingerprint);
    this.persistRetryStateToMeta(namespace, meta);
    return true;
  }

  /** Live in-process resilience snapshot (breaker + backoff population). */
  getExtractionResilienceStatus(): ExtractionResilienceStatus {
    let backoffFingerprintCount = 0;
    for (const nsMap of this.extractionRetryState.values()) {
      backoffFingerprintCount += nsMap.size;
    }
    return {
      breaker: this.providerBreaker.snapshot(),
      backoffFingerprintCount,
    };
  }

  // -------------------------------------------------------------------------
  // Main extraction pipeline
  // -------------------------------------------------------------------------

  async runExtraction(
    turns: BufferTurn[],
    options: {
      clearBufferAfterExtraction?: boolean;
      clearMatchingTurns?: boolean; retentionWindow?: readonly BufferTurn[];
      skipCharThreshold?: boolean;
      skipUserTurnThreshold?: boolean;
      deadlineMs?: number;
      bufferKey?: string;
      abortSignal?: AbortSignal;
      failOnExtractionFailure?: boolean;
      /** Write-rate commit boundary, after persistence returns. */
      onDurableCommit?: () => void;
      /** Disarm preemption once persistence can no longer be aborted. */
      onBeforePersist?: () => void;
      /**
       * Explicit namespace override for the write path (#460).  When set, this
       * is the namespace where extraction writes go instead of the one derived
       * from `defaultNamespaceForPrincipal(resolvePrincipal(sessionKey))`.
       * The resolved `principal` is still threaded into memory metadata for
       * provenance; only the storage target is overridden.
       */
      writeNamespaceOverride?: string;
      /**
       * Pin the provenance principal instead of deriving it from
       * `resolvePrincipal(sessionKey)`. When set, this is the identity an
       * access surface already authenticated; used so observed-turn provenance
       * is correct even though `turn.sessionKey` is the original key.
       */
      principalOverride?: string;
      /**
       * Access scope resolution may already have selected a profile while the
       * session context remains intentionally unbound. Reuse that plan for
       * persistence instead of deriving it from shared session state.
       */
      scopeProfileWritePlan?: ResolvedScopeProfilePlan | null;
      /**
       * Force the extractor call, bypassing the retry-backoff / circuit-breaker
       * gate (extraction hot-loop hardening). Set by explicit flush paths.
       */
      forceExtractionAttempt?: boolean;
    } = {}
  ): Promise<ExtractionRunResult> {
    log.debug(`running extraction on ${turns.length} turns`);
    const clearBufferAfterExtraction = options.clearBufferAfterExtraction ?? true;
    const clearMatchingTurns = options.clearMatchingTurns === true;
    const skipCharThreshold = options.skipCharThreshold ?? false;
    const skipUserTurnThreshold = options.skipUserTurnThreshold ?? false;
    const deadlineMs =
      typeof options.deadlineMs === "number" && Number.isFinite(options.deadlineMs) ? options.deadlineMs : undefined;
    const bufferKey = options.bufferKey ?? turns[0]?.sessionKey ?? "default";
    const throwIfDeadlineExceeded = (stage: string): void => {
      if (typeof deadlineMs === "number" && Date.now() >= deadlineMs) {
        throw new ExtractionDeadlineError(stage);
      }
    };
    const throwIfAborted = (stage: string): void => {
      throwIfRecallAborted(options.abortSignal, `extraction aborted (${stage})`);
    };
    const runPassiveCapture = async (
      captureTurns: readonly BufferTurn[],
      captureOptions: {
        sessionKey: string;
        principal?: string;
        namespace: string;
        bufferKey: string;
        isLiveSession: boolean;
        abortSignal?: AbortSignal;
      },
    ): Promise<void> => {
      const deadlineController =
        typeof deadlineMs === "number" && Number.isFinite(deadlineMs) ? new AbortController() : undefined;
      const captureSignal = combineExtractionAbortSignals(captureOptions.abortSignal ?? options.abortSignal,
        deadlineController);
      let deadlineTimer: NodeJS.Timeout | undefined;
      if (deadlineController && typeof deadlineMs === "number") {
        const scheduleDeadlineAbort = (): void => {
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            deadlineController.abort();
            return;
          }
          deadlineTimer = setTimeout(
            () => {
              if (Date.now() >= deadlineMs) {
                deadlineController.abort();
              } else {
                scheduleDeadlineAbort();
              }
            },
            Math.min(remainingMs, 2_147_483_647),
          );
        };
        scheduleDeadlineAbort();
      }
      try {
        await raceRecallAbort(
          this.deps.maybeCapturePassiveCorrections(captureTurns, {
            ...captureOptions,
            ...(captureSignal ? { abortSignal: captureSignal } : {}),
          }),
          captureSignal,
          "extraction aborted (during_passive_capture)",
        );
      } catch (error) {
        if (typeof deadlineMs === "number" && Date.now() >= deadlineMs) {
          throw new ExtractionDeadlineError("during_passive_capture");
        }
        throw error;
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }
    };
    const clearBuffer = async (clearOptions?: { ignoreAbort?: boolean }) => {
      options.onBeforePersist?.();
      if (clearOptions?.ignoreAbort !== true) {
        throwIfDeadlineExceeded("before_clear_buffer");
        throwIfAborted("before_clear_buffer");
      }
      if (clearBufferAfterExtraction) {
        await this.deps
          .getBuffer()
          .clearAfterExtraction(bufferKey, turns, clearMatchingTurns ? { allowNonPrefix: true } : undefined);
      }
    };

    // Skip extraction for cron job sessions - these are system operations, not user conversations
    const sessionKey = turns[0]?.sessionKey ?? "";
    if (sessionKey.includes(":cron:")) {
      log.debug(`skipping extraction for cron session: ${sessionKey}`);
      await clearBuffer();
      return {
        status: "skipped",
        reason: "cron_session",
        persistedCount: 0,
        durableOutputCount: 0,
      };
    }

    const normalizedTurns = turns
      // #3443: marked duplicate copies ride along for clearing/drop identity only; the representative is already here.
      .filter((t) => t.extractionDuplicateOf !== true)
      .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.content === "string")
      .map((t) => ({
        ...t,
        content: t.content.trim().slice(0, this.config.extractionMaxTurnChars),
      }))
      .filter((t) => t.content.length > 0);
    const targetTurns = normalizedTurns.filter((turn) => turn.extractionContextOnly !== true);
    if (targetTurns.length === 0) {
      log.debug("skipping extraction: no non-context turns after normalization");
      // Context-only turns may still contain corrections (review: "context-only
      // turns skip capture"). Scan normalizedTurns before clearing the buffer.
      if (normalizedTurns.length > 0) {
        throwIfDeadlineExceeded("before_context_only_capture");
        const capturePrincipal =
          typeof options.principalOverride === "string" && options.principalOverride.length > 0
            ? options.principalOverride
            : resolvePrincipal(sessionKey, this.config);
        const captureNamespace =
          typeof options.writeNamespaceOverride === "string" && options.writeNamespaceOverride.length > 0
            ? options.writeNamespaceOverride
            : this.deps.resolveSelfNamespace(sessionKey);
        await runPassiveCapture(normalizedTurns as BufferTurn[], {
          sessionKey,
          principal: capturePrincipal,
          namespace: captureNamespace,
          bufferKey,
          isLiveSession: clearBufferAfterExtraction,
        });
        throwIfDeadlineExceeded("before_context_only_clear");
      }
      await clearBuffer();
      return { status: "skipped", reason: "empty_normalized_turns", persistedCount: 0, durableOutputCount: 0 };
    }
    const sourceValidAt = this.latestSourceValidAtFromTurns(targetTurns);
    throwIfDeadlineExceeded("before_extract");
    throwIfAborted("before_extract");

    const userTurns = targetTurns.filter((t) => t.role === "user");
    const totalChars = targetTurns.reduce((sum, t) => sum + t.content.length, 0);
    const belowCharThreshold = totalChars < this.config.extractionMinChars;
    const belowUserTurnThreshold = !skipUserTurnThreshold && userTurns.length < this.config.extractionMinUserTurns;
    if ((!skipCharThreshold && belowCharThreshold) || belowUserTurnThreshold) {
      log.debug(`skipping extraction: below threshold (totalChars=${totalChars}, userTurns=${userTurns.length})`);
      // Passive correction capture runs even when extraction is skipped for
      // being below the char/user-turn threshold (review: "skipped extraction
      // skips capture"). A short correction like "stop using Vim" is under
      // extractionMinChars but is exactly the high-value case this feature
      // exists for. The write namespace resolves through the SAME scope-profile
      // plan as the full extraction path so corrections target the active
      // profile's write layer, not just resolveSelfNamespace (review:
      // "below-threshold wrong namespace"). The ACL in passiveCorrectionService
      // authorizes the actual plan/apply.
      {
        const capturePrincipal =
          typeof options.principalOverride === "string" && options.principalOverride.length > 0
            ? options.principalOverride
            : resolvePrincipal(sessionKey, this.config);
        const captureWO =
          typeof options.writeNamespaceOverride === "string" && options.writeNamespaceOverride.length > 0
            ? options.writeNamespaceOverride
            : undefined;
        const captureCodingCtx = sessionKey ? this.deps.getCodingContextForSession(sessionKey) : null;
        const captureCodingOv = resolveCodingNamespaceOverlay(
          captureCodingCtx,
          this.config.codingMode,
          this.config.defaultNamespace
        );
        const captureScopePlan = resolveScopeProfilePlan({
          config: this.config,
          principal: capturePrincipal,
          codingContext: captureCodingCtx,
          codingOverlay: captureCodingOv,
        });
        const captureNamespace =
          captureWO ?? captureScopePlan?.writeNamespace ?? this.deps.resolveSelfNamespace(sessionKey);
        await runPassiveCapture(normalizedTurns as BufferTurn[], {
          sessionKey,
          principal: capturePrincipal,
          namespace: captureNamespace,
          bufferKey,
          isLiveSession: clearBufferAfterExtraction,
        });
      }
      await clearBuffer();
      return {
        status: "skipped",
        reason: "below_threshold",
        persistedCount: 0,
        durableOutputCount: 0,
      };
    }

    // Provenance principal honours the access-surface override (#1495 thread 1,
    // mirroring the recall path's `principalOverride`, issue #570 PR 4). Access
    // surfaces that authenticated the caller at the transport layer pass their
    // resolved principal so provenance uses the SAME identity the surface
    // authorized, instead of `resolvePrincipal(sessionKey)` — which on a
    // namespace-prefixed key would collapse to `default`. The ORIGINAL,
    // un-prefixed session key still drives threading.
    const principal =
      typeof options.principalOverride === "string" && options.principalOverride.length > 0
        ? options.principalOverride
        : resolvePrincipal(sessionKey, this.config);
    // Write path — explicit callers still win. Otherwise, an active hosted
    // scope profile owns the extraction write target so hook-captured turns land
    // in the same layer that profile recall searches. Without a profile, preserve
    // the existing coding-agent overlay behavior (issue #569).
    const explicitWriteNamespace =
      typeof options.writeNamespaceOverride === "string" && options.writeNamespaceOverride.length > 0
        ? options.writeNamespaceOverride
        : undefined;
    const codingContextForWrite = sessionKey ? this.deps.getCodingContextForSession(sessionKey) : null;
    const codingOverlayForWrite = resolveCodingNamespaceOverlay(
      codingContextForWrite,
      this.config.codingMode,
      this.config.defaultNamespace
    );
    const scopeProfileGatePlan =
      options.scopeProfileWritePlan !== undefined
        ? options.scopeProfileWritePlan
        : resolveScopeProfilePlan({
            config: this.config,
            principal,
            codingContext: codingContextForWrite,
            codingOverlay: codingOverlayForWrite,
          });
    const scopeProfileWritePlan =
      explicitWriteNamespace && options.scopeProfileWritePlan === undefined
        ? null
        : scopeProfileGatePlan;
    if (scopeProfileWritePlan) {
      const selectedLayer = scopeProfileWritePlan.layers.find((layer) => layer.id === scopeProfileWritePlan.writeLayer);
      const writeNamespaceReadable = scopeProfileWritePlan.readNamespaces.includes(
        scopeProfileWritePlan.writeNamespace
      );
      if (!selectedLayer?.writable || !writeNamespaceReadable) {
        log.warn(
          `runExtraction: skipping scope profile ${scopeProfileWritePlan.profileId} because write layer ${scopeProfileWritePlan.writeLayer} is not writable inside the profile read stack`
        );
        // Policy refusal (same family as namespace_write_revoked): the window
        // stays in the buffer/claim pending a later attempt. Clearing here
        // would destroy content policy never wrote — the claim drain would
        // erase denied backlog and ack it as drained.
        return {
          status: "skipped",
          reason: "scope_profile_no_writable_layer",
          retainedBuffer: true,
          persistedCount: 0,
          durableOutputCount: 0,
        };
      }
    }
    const selfNamespace =
      explicitWriteNamespace ??
      scopeProfileWritePlan?.writeNamespace ??
      this.deps.applyCodingNamespaceOverlay(sessionKey, defaultNamespaceForPrincipal(principal, this.config));
    const extractionDeadlineController =
      typeof deadlineMs === "number" && Number.isFinite(deadlineMs)
        ? new AbortController()
        : undefined;
    const shutdownSignal = this.deps.shutdownSignal;
    const callerAbortSignal =
      options.abortSignal && shutdownSignal
        ? AbortSignal.any([options.abortSignal, shutdownSignal])
        : (options.abortSignal ?? shutdownSignal);
    const extractionAbortSignal = extractionDeadlineController
      ? callerAbortSignal
        ? AbortSignal.any([callerAbortSignal, extractionDeadlineController.signal])
        : extractionDeadlineController.signal
      : callerAbortSignal;
    let extractionDeadlineTimer: NodeJS.Timeout | undefined;
    const clearExtractionDeadlineTimer = (): void => {
      if (extractionDeadlineTimer) {
        clearTimeout(extractionDeadlineTimer);
        extractionDeadlineTimer = undefined;
      }
    };
    const runDeadlineAware = async <T>(
      operation: () => Promise<T>,
      phase: string,
      clearTimerOnError = true,
      options: { ignoreAbort?: boolean; ignoreDeadline?: boolean } = {},
    ): Promise<T> => {
      const operationSignal = options.ignoreAbort ? undefined : extractionAbortSignal;
      try {
        if (!options.ignoreDeadline && typeof deadlineMs === "number" && Date.now() >= deadlineMs) {
          throwIfDeadlineExceeded(phase);
        }
        if (operationSignal?.aborted) {
          throwIfAborted(phase);
        }
        return await raceRecallAbort(
          operation(),
          operationSignal,
          `extraction aborted (${phase})`,
        );
      } catch (error) {
        if (clearTimerOnError) clearExtractionDeadlineTimer();
        if (!options.ignoreDeadline && typeof deadlineMs === "number" && Date.now() >= deadlineMs) {
          throw new ExtractionDeadlineError(phase);
        }
        throw error;
      }
    };
    if (extractionDeadlineController && typeof deadlineMs === "number") {
      const deadline = deadlineMs;
      const maxTimerDelayMs = 2_147_483_647;
      const scheduleDeadlineAbort = (): void => {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          extractionDeadlineController.abort();
          return;
        }
        extractionDeadlineTimer = setTimeout(() => {
          if (Date.now() >= deadline) {
            extractionDeadlineController.abort();
          } else {
            scheduleDeadlineAbort();
          }
        }, Math.min(remainingMs, maxTimerDelayMs));
      };
      scheduleDeadlineAbort();
    }
    const storage = await runDeadlineAware(
      () => this.deps.getStorageRouter().storageFor(selfNamespace),
      "during_storage",
    );
    const shouldPersistProcessedFingerprint = targetTurns.some((turn) => turn.persistProcessedFingerprint === true);
    const extractionFingerprint = this.buildExtractionFingerprint(targetTurns, bufferKey);
    let meta = extractionFingerprint && shouldPersistProcessedFingerprint
      ? await runDeadlineAware(() => storage.loadMeta(), "during_load_meta")
      : null;
    if (
      extractionFingerprint &&
      shouldPersistProcessedFingerprint &&
      (meta?.processedExtractionFingerprints ?? []).some((entry) => entry.fingerprint === extractionFingerprint)
    ) {
      await runDeadlineAware(() => clearBuffer(), "during_clear_buffer");
      clearExtractionDeadlineTimer();
      return {
        status: "skipped",
        reason: "processed_fingerprint",
        persistedCount: 0,
        durableOutputCount: 0,
      };
    }

    // Extraction retry/backoff + circuit-breaker gate (extraction hot-loop
    // hardening). Suppresses re-attempts of a recently-failed fingerprint and
    // short-circuits every fingerprint while the provider breaker is open, so a
    // failing LLM endpoint is not hammered once per observe. Forced flushes and
    // fail-closed callers bypass the gate (rule 18) but still record failures.
    // On a suppressed attempt the buffer is deliberately NOT cleared, so no
    // extractable turn is dropped — it is retried after cooldown/nextEligibleAt.
    const forcedExtractionAttempt =
      options.failOnExtractionFailure === true || options.forceExtractionAttempt === true;
    // Resolve the gate through the shared lifecycle capability plan (issue
    // #1523) rather than reading the raw config flag at each call site.
    const extractionRetryEnabled = resolveMemoryLifecycleCapabilities(this.config).extractionRetry;
    let extractionProbeOwned = false;
    let extractionProbeToken: ProbeOwnerToken | undefined;
    if (extractionFingerprint && !forcedExtractionAttempt && extractionRetryEnabled) {
      try {
        meta ??= await runDeadlineAware(() => storage.loadMeta(), "during_retry_gate");
        this.hydrateRetryStateFromMeta(selfNamespace, meta);
        const nowMs = Date.now();
        const probeAttempt = this.providerBreaker.acquire(nowMs);
        extractionProbeOwned = probeAttempt.probe;
        extractionProbeToken = probeAttempt.token;
        let suppressReason: "provider_circuit_open" | "extraction_backoff" | null = null;
        if (probeAttempt.suppressed) {
          suppressReason = "provider_circuit_open";
        } else {
          const st = this.extractionRetryState.get(selfNamespace)?.get(extractionFingerprint);
          if (st && nowMs < st.nextEligibleAtMs) suppressReason = "extraction_backoff";
        }
        if (suppressReason) {
          // Passive correction capture is local and must not be delayed by a
          // provider cooldown. It remains fail-open.
          try {
            await runDeadlineAware(
              () => runPassiveCapture(normalizedTurns as BufferTurn[], {
                sessionKey,
                principal,
                namespace: selfNamespace,
                bufferKey,
                isLiveSession: clearBufferAfterExtraction,
              }),
              "during_passive_capture",
            );
          } catch (captureErr) {
            if (captureErr instanceof ExtractionDeadlineError) throw captureErr;
            log.warn("runExtraction: passive correction capture failed on suppressed attempt (non-fatal)", captureErr);
          }
          clearExtractionDeadlineTimer();
          // Backoff suppression exits inside the gate, before the wrapper
          // finally: release an acquired probe here (codex follow-up) so a
          // cooldown-expired fingerprint cannot pin the breaker half_open.
          if (extractionProbeOwned) this.providerBreaker.releaseProbe(extractionProbeToken);
          return { status: "skipped", reason: suppressReason, persistedCount: 0, durableOutputCount: 0 };
        }
      } catch (err) {
        if (err instanceof ExtractionDeadlineError) throw err;
        // Fail-open: a gate error must never block extraction.
        log.warn("runExtraction: extraction retry gate check failed; proceeding (fail-open)", err);
      }
    }
    // Pass existing entity names so the LLM can reuse them instead of inventing variants.
    // The probe owner must release on ANY pre-persistence exit too (codex P1):
    // the big try below only covers from the extract call onward.
    try {
      const existingEntities = await runDeadlineAware(
        () => storage.listEntityNames(),
        "during_list_entity_names",
      );
      let result: ExtractionResult;
      // The half-open probe is bounded: one that gets no answer in time counts as
      // a provider failure (re-opens the breaker) instead of holding every other
      // attempt until the provider answers or times out.
      const probe = startProbeDeadline(extractionProbeOwned, extractionAbortSignal, this.deps.halfOpenProbeTimeoutMs);
      try {
        result = await raceRecallAbort(
          this.extractChunked(normalizedTurns, existingEntities, probe.signal),
          probe.signal,
          "extraction aborted (during_extract)",
        );
      } catch (error) {
        const pastDeadline = deadlineMs !== undefined && Date.now() >= deadlineMs;
        // Keep the caller deadline timer running while a probe timeout is turned into a failure result.
        if (pastDeadline || !probe.timedOut()) clearExtractionDeadlineTimer();
        if (pastDeadline) throw new ExtractionDeadlineError("during_extract");
        if (!probe.timedOut()) throw error;
        log.warn("runExtraction: half-open probe got no answer in time; treating it as a provider failure");
        result = probeTimedOutResult();
      } finally {
        probe.stop();
      }
    try {
      throwIfDeadlineExceeded("before_persist");
      throwIfAborted("before_persist");

    // Defensive: validate extraction result before processing. Explicit
    // fail-closed callers, such as flush-plan import, must not observe
    // malformed extractor output as a successful skip.
    if (!result) {
      log.warn("runExtraction: extraction returned null/undefined");
      if (options.failOnExtractionFailure) {
        throw new Error("extraction failed: invalid_extraction_result");
      }
      // Actual extraction failure: the window is retained for a retry (same
      // no-drop contract as a recorded provider failure), never destroyed.
      return {
        status: "skipped",
        reason: "invalid_extraction_result",
        retainedBuffer: true,
        failureClass: "parse_empty",
        persistedCount: 0,
        durableOutputCount: 0,
      };
    }
    const invalidExtractionResultFields = [
      ["facts", result.facts],
      ["entities", result.entities],
      ["questions", result.questions],
      ["profileUpdates", result.profileUpdates],
    ]
      .filter(([, value]) => !Array.isArray(value))
      .map(([field]) => field);
    if (invalidExtractionResultFields.length > 0) {
      log.warn("runExtraction: extraction returned invalid collection fields", {
        invalidFields: invalidExtractionResultFields,
        resultKeys: typeof result === "object" && result !== null ? Object.keys(result) : [],
      });
      if (options.failOnExtractionFailure) {
        throw new Error("extraction failed: invalid_extraction_result");
      }
      // Actual extraction failure: the window is retained for a retry (same
      // no-drop contract as a recorded provider failure), never destroyed.
      return {
        status: "skipped",
        reason: "invalid_extraction_result",
        retainedBuffer: true,
        failureClass: "parse_empty",
        persistedCount: 0,
        durableOutputCount: 0,
      };
    }
    const extractionFailure =
      typeof result.extractionFailure === "string" && result.extractionFailure.trim().length > 0
        ? result.extractionFailure
        : undefined;
    // Issue #3140: surface extraction-LLM outages on /health and as an
    // ERROR-level deduplicated event instead of debug-only lines. Records on
    // every completed attempt so a later success clears the failure.
    if (extractionFailure) {
      recordExtractionLlmFailure(extractionFailure);
      emitExtractionLlmFailureError(extractionFailure, result.extractionFailureClass);
    } else if (result.extractionSkippedReason !== undefined) {
      // Prefiltered batch: no LLM was contacted, so we cannot confirm or deny
      // reachability. Do not clear the outage state.
    } else {
      recordExtractionLlmSuccess();
    }
    let recordedRetryFailure = false;
    // Record failure into backoff/breaker state, or heal on success. Runs for
    // every result path (empty and durable), before the fail-closed throw, so a
    // forced flush still records its failure (rule 18). Gated by
    // extractionRetryEnabled so a disabled feature restores prior behavior.
    if (extractionFingerprint && extractionRetryEnabled) {
      if (extractionFailure) {
        const failureClass = result.extractionFailureClass ?? "provider_retryable";
        try {
          await runDeadlineAware(
            () =>
              storage.updateMeta((freshMeta) =>
                this.recordExtractionFailure(selfNamespace, extractionFingerprint, failureClass, freshMeta, Date.now(), extractionProbeToken),
              ),
            "during_retry_bookkeeping_save",
            false,
          );
          recordedRetryFailure = true;
        } catch (err) {
          if (err instanceof ExtractionDeadlineError) throw err;
          // Fail-open, but retain the turns (a cleared buffer with no retry state drops them). Only a
          // LOCK skip reaches here without the mutator having run — a later save must not double-count.
          if (err instanceof Error && err.message.includes("meta.json.lock not acquired"))
            this.applyExtractionFailureToMemory(selfNamespace, extractionFingerprint, failureClass, Date.now(), extractionProbeToken);
          recordedRetryFailure = true;
          log.warn("runExtraction: retry state kept in memory; meta persist will catch up", err);
        }
      } else if (result.extractionSkippedReason === undefined) {
        // Provider responded without failure → breaker heals; clear any
        // parked backoff for this fingerprint so it proceeds normally.
        // PRRT_kwDORJXyws6zxG6u: pass the run's probe token so the settlement
        // only applies to a probe this run owns.
        this.providerBreaker.success(extractionProbeToken);
        try {
          await runDeadlineAware(
            () =>
              storage.updateMeta((freshMeta) => {
                // Hydrate the mirror from persisted meta before clearing: a forced flush
                // bypassed the retry gate, and a stale persisted entry would keep blocking.
                this.hydrateRetryStateFromMeta(selfNamespace, freshMeta);
                // `false` skips the save when nothing was parked for this fingerprint.
                return this.clearExtractionRetryEntry(selfNamespace, extractionFingerprint, freshMeta);
              }),
            "during_retry_bookkeeping_save",
            false,
          );
        } catch (err) {
          if (err instanceof ExtractionDeadlineError) throw err;
          log.warn("runExtraction: failed to persist cleared retry state (non-fatal)", err);
        }
      }
    }
    if (options.failOnExtractionFailure && extractionFailure) {
      throw new Error(`extraction failed: ${extractionFailure}`);
    }
    // #3227: one count covers every enabled durable output kind, so a
    // reflection-only or relationship-only result reaches persistence.
    const durableOutputCount = countRequestedDurableOutputs(result, this.config);
    if (durableOutputCount === 0) {
      log.debug("runExtraction: extraction produced no durable outputs; skipping persistence");
      if (extractionFailure) {
        log.warn(
          "runExtraction: extraction reported failure with no durable outputs; not marking fingerprint processed",
          { extractionFailure }
        );
      }
      const emptySuccessCommit = {
        storage,
        extractionFingerprint,
        shouldPersistProcessedFingerprint,
        hasExtractionFailure: Boolean(extractionFailure),
        extractionSkippedReason: result.extractionSkippedReason,
        recordProcessedExtractionFingerprint: this.deps.recordProcessedExtractionFingerprint,
        runDeadlineAware,
        isDeadlineError: (error: unknown) => error instanceof ExtractionDeadlineError,
      };
      if (shouldPersistProcessedFingerprint) {
        await commitEmptySuccessExtraction(emptySuccessCommit);
      }
      await runPassiveCapture(normalizedTurns as BufferTurn[], {
        sessionKey,
        principal,
        namespace: selfNamespace,
        bufferKey,
        isLiveSession: clearBufferAfterExtraction,
      });
      // Issue #3415: retention follows the actual extraction failure, not the
      // retry bookkeeping. With retry disabled no backoff state is recorded,
      // but the failed turns are still kept for the next attempt — clearing
      // them is silent loss. A successful empty result still clears below.
      if (extractionFailure) {
        log.debug("runExtraction: retaining buffer after failed extraction", { extractionFailure });
      } else {
        await clearBuffer();
      }
      if (!shouldPersistProcessedFingerprint) {
        await commitEmptySuccessExtraction(emptySuccessCommit);
      }
      return emptyExtractionResult(Boolean(extractionFailure), result.extractionFailureClass);
    }

    let threadIdForExtraction: string | null = null;
    if (resolvePresentationCapabilities(this.config).threading && turns.length > 0) {
      const lastTurn = turns[turns.length - 1];
      try {
        threadIdForExtraction = await runDeadlineAware(
          () => this.deps.getThreading().processTurn(lastTurn, []),
          "during_threading",
        );
      } catch (err) {
        if (err instanceof ExtractionDeadlineError) throw err;
        // Fail-open: threading errors must not block memory persistence.
        log.warn("[threading] processTurn failed before persistence (non-fatal)", err);
      }
    }
    const originContext = deriveExtractionOriginContext(targetTurns, result.sourceConnector);
    options.onBeforePersist?.();
    throwIfDeadlineExceeded("before_persist");
    throwIfAborted("before_persist");

    const { persistedIds, deferredCount, pendingReviewIds } = await this.deps.persistExtraction(
      result,
      storage,
      threadIdForExtraction,
      { sessionKey, principal, validAt: sourceValidAt, ...originContext },
      // Pass the KNOWN base namespace (NHIdx) so the catalog write touch records the
      // real namespace rather than a guess decoded from the storage dir.
      selfNamespace,
      scopeProfileWritePlan,
      // Verbatim source turns for the faithfulness gate (#1576) so it can
      // locate a quote per fact when #1575 spans are absent.
      normalizedTurns
        .map((t) => t.content)
        .join("\n\n")
    );
    try {
      options.onDurableCommit?.();
    } catch (error) {
      log.warn("runExtraction: durable-commit callback failed", error);
    }
    const runPostPersistBestEffort = runExtractionPostPersistBestEffort.bind(null, runDeadlineAware);
    await tagPersistedMemories(storage, persistedIds, this.config);
    const postPersist = await runExtractionPostPersist({
      result,
      storage,
      extractionFingerprint: extractionFingerprint ?? undefined,
      shouldPersistProcessedFingerprint,
      recordProcessedExtractionFingerprint: this.deps.recordProcessedExtractionFingerprint,
      runDeadlineAware,
      isDeadlineError: (error) => error instanceof ExtractionDeadlineError,
      createDeadlineError: (stage) => new ExtractionDeadlineError(stage),
      deadlineMs,
      clearBufferAfterExtraction,
      runPostPersistBestEffort,
      extractionJudgeShadow: this.config.extractionJudgeShadow,
      deferredCount,
      normalizedTurns: normalizedTurns as BufferTurn[],
      bufferKey,
      retainDeferredTurns: (key, retainedTurns, max) =>
        this.deps.getBuffer().retainDeferredTurns(key, retainedTurns, max, options.retentionWindow ?? turns),
      clearBuffer,
      failOnExtractionFailure: options.failOnExtractionFailure === true,
    });
    const postPersistMetadataFailed = postPersist.metadataFailed;

    // Passive correction capture (issue #1581) — detect corrections expressed
    // passively in the extracted turns and route to the Correction Contract.
    // Runs AFTER persistence + buffer clear so a capture failure never blocks
    // the extraction return. `clearBufferAfterExtraction` gates live-session
    // auto-apply (replay/import → queue-only).
    await runPostPersistBestEffort("during_post_persist_passive_capture", () =>
      runPassiveCapture(normalizedTurns as BufferTurn[], {
        sessionKey,
        principal,
        namespace: selfNamespace,
        bufferKey,
        isLiveSession: clearBufferAfterExtraction,
        abortSignal: extractionAbortSignal,
      }),
    );

    // Build memory box from this extraction (v8.0 Phase 2A)
    // Topics are derived from the current extraction's facts and entities only —
    // not from readAllMemories() — so box topics accurately reflect the current
    // session window and the call is free of expensive full-corpus I/O.
    if (resolvePresentationCapabilities(this.config).memoryBoxes && persistedIds.length > 0) {
      const extractionTopics = deriveTopicsFromExtraction(result);
      // Derive episodic metadata from buffer turns (REMem-inspired)
      const firstUserTurn = turns.find((t) => t.role === "user");
      const boxGoal = firstUserTurn?.content?.slice(0, 100)?.trim() || undefined;
      await runPostPersistBestEffort("during_memory_box", () =>
        this.deps.boxBuilderFor(storage).onExtraction({
          topics: extractionTopics,
          memoryIds: persistedIds,
          timestamp: new Date().toISOString(),
          goal: boxGoal,
        }),
      );
    }

    // Batch-append persisted IDs so non-fact memories (entities/questions) are
    // always attached to the thread. The helper excludes pending_review ids (#1635).
    if (resolvePresentationCapabilities(this.config).threading && threadIdForExtraction && persistedIds.length > 0) {
      await runPostPersistBestEffort("during_thread_episode_append", () =>
        this.deps.appendPersistedThreadEpisodes(threadIdForExtraction, persistedIds, pendingReviewIds),
      );
    }

    // Thread title update for the already-established thread context.
    if (resolvePresentationCapabilities(this.config).threading && threadIdForExtraction) {
      const conversationContent = turns.map((t) => t.content).join(" ");
      await runPostPersistBestEffort("during_thread_title_update", () =>
        this.deps.getThreading().updateThreadTitle(threadIdForExtraction, conversationContent),
      );
    }

    // Check if consolidation is needed (debounced + non-zero gated).
    const nonZeroExtraction = durableOutputCount > 0;
    try {
      // The increment of nonZeroExtractionsSinceConsolidation moved into
      // the scheduler with the rest of the cadence state (issue #1526 PR1).
      this.deps.maybeScheduleConsolidation(nonZeroExtraction);
    } catch (err) {
      log.warn("runExtraction: consolidation scheduling failed after persistence (non-fatal)", err);
    }

    try {
      this.deps.requestQmdMaintenance();
    } catch (err) {
      log.warn("runExtraction: QMD maintenance scheduling failed after persistence (non-fatal)", err);
    }

    await runPostPersistBestEffort("during_tier_migration", () =>
      this.deps.runTierMigrationCycle(storage, "extraction"),
    );

    return {
      status: "completed",
      persistedCount: persistedIds.length,
      durableOutputCount,
      postPersistMetadataFailed,
    };
    } finally {
      clearExtractionDeadlineTimer();
    }
    } finally {
      // The half-open probe is OWNED, not timed: the WRAPPER finally releases
      // it on every exit path, including pre-persistence ones (codex P1) that
      // never reach the inner try above.
      if (extractionProbeOwned) this.providerBreaker.releaseProbe(extractionProbeToken);
    }
  }

  /**
   * Split a claim's turn list across sequential extract() calls capped at
   * extractionPromptMaxChars of turn content per call. Every turn goes to
   * exactly one call — chunking never drops or samples turns; it keeps each
   * call's prompt small enough to finish inside the caller's LLM time budget
   * (giant prompts abort at the caller's timeout and burn the whole attempt).
   * Budget 0 disables chunking.
   */
  private async extractChunked(
    turns: BufferTurn[],
    existingEntities: string[],
    signal?: AbortSignal,
  ): Promise<ExtractionResult> {
    const budget = this.config.extractionPromptMaxChars;
    if (!(budget > 0)) {
      return this.deps.getExtraction().extract(turns, existingEntities, signal);
    }
    const chunks: BufferTurn[][] = [[]];
    let chars = 0;
    for (const turn of turns) {
      const size = turn.content.length;
      if (chars > 0 && chars + size > budget) {
        chunks.push([]);
        chars = 0;
      }
      chunks[chunks.length - 1]!.push(turn);
      chars += size;
    }
    if (chunks.length === 1) {
      return this.deps.getExtraction().extract(turns, existingEntities, signal);
    }
    const merged: ExtractionResult = {
      facts: [],
      profileUpdates: [],
      entities: [],
      questions: [],
    };
    const entityNames = [...existingEntities];
    for (const chunk of chunks) {
      const part = await this.deps.getExtraction().extract(chunk, entityNames, signal);
      // A provider failure keeps the single-call surface so the run stays
      // retryable under the no-drop contract; a per-chunk prefilter skip is
      // not a failure — later chunks can still carry real facts.
      if (part.extractionFailure) return part;
      if (part.extractionSkippedReason) continue;
      merged.facts.push(...part.facts);
      merged.profileUpdates.push(...part.profileUpdates);
      merged.entities.push(...part.entities);
      merged.questions.push(...part.questions);
      if (part.relationships) {
        merged.relationships = [...(merged.relationships ?? []), ...part.relationships];
      }
      merged.identityReflection ??= part.identityReflection;
      merged.episodeTitle ??= part.episodeTitle;
      merged.sourceConnector ??= part.sourceConnector;
      // Entity names found in earlier chunks flow into later calls so the
      // LLM reuses them instead of inventing variants.
      entityNames.push(...part.entities.map((entity) => entity.name));
    }
    log.debug(
      `extraction chunked: ${turns.length} turns across ${chunks.length} calls (budget ${budget} chars)`,
    );
    return merged;
  }
}
