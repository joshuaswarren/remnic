/**
 * Recall-entry coordinator — extracted from the orchestrator
 * (issue #1526, seam 28).
 *
 * Owns the public recall() entry surface: the init gate + timeout
 * fallback around recallInternal, recall failure logging/suppression,
 * recall result publication, and eval shadow-recall queueing.
 *
 * Behavior-preserving move (late-binding selfDeps wiring, seams 18–27).
 */

import { type CapabilitySet, type GraphConstructionCapabilitySet, type MemoryLifecycleCapabilitySet, resolveCapabilities, resolveEvalCapabilities, resolveGraphConstructionCapabilities, resolveNamespaceCapabilities, resolveRecallAuxiliaryCapabilities } from "../capabilities.js";
import { type EvalShadowRecallRecord, recordEvalShadowRecall } from "../evals.js";
import { StorageManager } from "../index.js";
import { log } from "../logger.js";
import { resolvePrincipal } from "../namespaces/principal.js";
import { type RecallSectionAppendOptions, type RecallSectionBuckets } from "./recall-section-coordinator.js";
import { type RecallInvocationOptions, abortRecallError } from "./orchestrator-helpers.js";
import { isAbortError } from "../abort-error.js";
import { ProfilingCollector } from "../profiling.js";
import { trustResultFor, type TrustStageResultItem } from "../trust-score-stage.js";
import type { RecallResultFormatter } from "./recall-result-formatter.js";
import type { IdentityInjectionMode, PluginConfig, QmdSearchResult, RecallPlanMode } from "../types.js";
import { UNKNOWN_UNLESS_ANSWERED } from "../entity-claim-confidence.js";
import { isUnreliable } from "../memory-worth.js";
import { stateViewPacketActive } from "../recall-state-view-anchors.js";
import { resultStateViewKey, stateViewPacketKeys } from "../recall-state-view.js";
import { applyRecallStateViews } from "../recall-state-view-wire.js";
import { composeRecallContext } from "../recall-context-composition.js";
import { clientDeadlineTimerMs, resolveClientDeadlineAtMs } from "../recall-qos.js";
import {
  memoriesToStandingEntries,
  prefixStandingMemoryBlock,
  renderStandingMemoryBlock,
  StandingBlockFreezeCache,
} from "../standing-memory-recall.js";
import {
  notifyContextComposition,
  recallFailureComposition,
} from "../recall-composition-decision.js";

export interface RecallEntryDeps {
  appendRecallSection(
    sectionBuckets: RecallSectionBuckets,
    sectionId: string,
    content: string,
    options?: RecallSectionAppendOptions,
  ): boolean;
  readonly config: PluginConfig;
  enqueueDirectAnswerObservation(
    prompt: string,
    sessionKey: string,
    namespaceOverride: string | undefined,
    principalOverride: string | undefined,
    caps: CapabilitySet,
    namespacesEnabled: boolean,
  ): void;
  evalShadowWriteChain: Promise<void>;
  extractMemoryIdsFromResults(results: QmdSearchResult[]): string[];
  recallResultFormatter: RecallResultFormatter;
  readonly initPromise: Promise<void> | null;
  lastRecallFailureAtMs: number;
  lastRecallFailureLogAtMs: number;
  logRecallFailure(cause: unknown, traceId?: string): void;
  readonly profiler: ProfilingCollector;
  recallInternal(
    prompt: string,
    sessionKey?: string,
    options?: RecallInvocationOptions,
    caps?: CapabilitySet,
    graphCaps?: GraphConstructionCapabilitySet,
    lifecycleCaps?: MemoryLifecycleCapabilitySet,
  ): Promise<string>;
  readonly storage: StorageManager;
  suppressedRecallFailures: number;
  trackRecallBackgroundWrite(promise: Promise<void>, label: string): void;
}

export class RecallEntryCoordinator {
  /**
   * Workbook #238: the rendered standing block freezes per session for at
   * most 24h so the upper recall payload stays byte-identical across turns
   * and per-turn recall appends only to the volatile tail.
   */
  private readonly standingBlockFreeze = new StandingBlockFreezeCache();

  constructor(
    private readonly deps: RecallEntryDeps,
  ) {}

  async recall(
    prompt: string,
    sessionKey?: string,
    options: RecallInvocationOptions = {},
  ): Promise<string> {
    // Resolve the recall-operation capability gates ONCE, at the operation
    // entry, and thread the frozen set down (issue #1523). Never re-read the
    // migrated flags off `this.deps.config` mid-operation.
    const caps = resolveCapabilities(this.deps.config);
    const graphCaps = resolveGraphConstructionCapabilities(this.deps.config); // #1566 Cluster A
    const abortController = new AbortController();
    let clientDeadlineFired = false;
    let clientDeadlineHandle: NodeJS.Timeout | null = null;
    let outerTimeoutFired = false;
    const onAbort = () => {
      // Real caller cancellation retires the deadline timer too: a late fire
      // must not flip clientDeadlineFired and reclassify the abort as a
      // timeout (#3514 review).
      if (clientDeadlineHandle) {
        clearTimeout(clientDeadlineHandle);
        clientDeadlineHandle = null;
      }
      abortController.abort();
    };
    if (options.abortSignal?.aborted) {
      abortController.abort();
    } else {
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
    }

    const principal =
      typeof options.principalOverride === "string" &&
      options.principalOverride.length > 0
        ? options.principalOverride
        : resolvePrincipal(sessionKey, this.deps.config);
    const namespacesEnabled = resolveNamespaceCapabilities(this.deps.config).namespaces;
    if (namespacesEnabled && !principal) {
      throw new Error("authentication required: namespaces are enabled and no principal was supplied");
    }

    // Resolve the client's absolute deadline ONCE at method entry (issue
    // #3499): a relative budget then counts from arrival, and this abort
    // timer bounds the init gate, standing reads, and the inner race. It is
    // armed after validation so a rejecting call never leaks the timer.
    const clientDeadlineAtMs = resolveClientDeadlineAtMs(options.deadlineMs, Date.now());
    if (clientDeadlineAtMs !== null) {
      clientDeadlineHandle = setTimeout(() => {
        if (options.abortSignal?.aborted) return;
        clientDeadlineFired = true;
        abortController.abort();
      }, clientDeadlineTimerMs(clientDeadlineAtMs, Date.now()));
    }

    // Wait for initialization to complete before attempting recall. The timeout
    // is configurable so OpenClaw's per-hook budget and Remnic's internal init
    // gate can stay aligned during cold starts.
    let initGateTimeoutHandle: NodeJS.Timeout | null = null;
    let onInitGateAbort: (() => void) | null = null;
    if (this.deps.initPromise) {
      const gateResult = await Promise.race([
        this.deps.initPromise.then(() => "ok" as const),
        new Promise<"timeout">((resolve) => {
          initGateTimeoutHandle = setTimeout(
            () => resolve("timeout"),
            options.interactiveRecall ? Math.min(15, this.deps.config.initGateTimeoutMs) : this.deps.config.initGateTimeoutMs,
          );
        }),
        abortController.signal.aborted
          ? Promise.resolve("aborted" as const)
          : new Promise<"aborted">((resolve) => {
              onInitGateAbort = () => resolve("aborted");
              abortController.signal.addEventListener(
                "abort",
                onInitGateAbort,
                { once: true },
              );
            }),
      ]);
      if (initGateTimeoutHandle) clearTimeout(initGateTimeoutHandle);
      if (onInitGateAbort)
        abortController.signal.removeEventListener("abort", onInitGateAbort);
      // A fired client deadline is a timeout, not cancellation — the flow
      // below then degrades to the missing-note response instead of "".
      if (gateResult === "aborted" && !clientDeadlineFired) {
        this.deps.logRecallFailure(abortRecallError("recall aborted before init"), options.traceId);
        if (clientDeadlineHandle) clearTimeout(clientDeadlineHandle);
        return "";
      }
      if (gateResult === "timeout") {
        log.warn("recall: init gate timed out — proceeding without full init");
      }
    }

    // Secure-store lock gate (issue #690 PR 3/4).
    // If secure-store is enabled but the keyring holds no key for this
    // memory directory, reject recall with a clear human-readable error
    // rather than surfacing a cryptic SecureStoreLockedError from deep
    // inside the storage layer.
    if (resolveRecallAuxiliaryCapabilities(this.deps.config).secureStore && !this.deps.storage.isSecureStoreUnlocked()) {
      const lockedMsg =
        "[secure-store locked] Memory store is encrypted and locked. " +
        "Unlock the secure-store inside this daemon process, or restart the daemon through a secure-store aware launcher that installs the key.";
      log.warn("recall blocked: secure-store is locked");
      if (clientDeadlineHandle) clearTimeout(clientDeadlineHandle);
      return lockedMsg;
    }

    let standingText = "";
    const standingBudget =
      typeof options.budgetCharsOverride === "number" &&
      Number.isInteger(options.budgetCharsOverride) &&
      options.budgetCharsOverride >= 0
        ? options.budgetCharsOverride
        : this.deps.config.recallBudgetChars;
    const shouldReadStandingBlock =
      this.deps.config.recallStandingBlock && !namespacesEnabled && standingBudget !== 0 && !options.asOf;
    if (shouldReadStandingBlock) {
      try {
        await options.onRecallPlanResolved?.("no_recall", [this.deps.config.defaultNamespace]);
      } catch (err) {
        log.warn(`standing-memory plan callback failed: ${err}`);
      }
      const freezeKey = StandingBlockFreezeCache.keyFor(sessionKey, options.sourceConnector);
      const frozenStanding = this.standingBlockFreeze.get(freezeKey);
      if (frozenStanding !== null) {
        standingText = frozenStanding;
      } else {
        try {
          const memories = await this.deps.storage.readAllMemories({ abortSignal: abortController.signal });
          standingText = renderStandingMemoryBlock(
            this.deps.config,
            memoriesToStandingEntries(memories, { requestingConnector: options.sourceConnector }),
          );
          this.standingBlockFreeze.set(freezeKey, standingText);
        } catch (err) {
          log.warn(`standing memory block skipped: ${err}`);
        }
      }
    }
    let innerBudget = options.budgetCharsOverride;
    const innerObserver = options.onContextComposition;
    let recallOptions: RecallInvocationOptions;
    recallOptions = {
      ...options,
      abortSignal: abortController.signal,
      budgetCharsOverride: innerBudget,
      onRecallPlanResolved: options.onRecallPlanResolved || shouldReadStandingBlock
        ? async (mode: RecallPlanMode, readNamespaces: readonly string[]) => {
            const versionNamespaces =
              mode === "no_recall" && !shouldReadStandingBlock
                ? []
                : shouldReadStandingBlock && !readNamespaces.includes(this.deps.config.defaultNamespace)
                  ? [...readNamespaces, this.deps.config.defaultNamespace]
                  : readNamespaces;
            await options.onRecallPlanResolved?.(mode, versionNamespaces);
            innerBudget = standingText.length > 0 && standingBudget > 0
              ? Math.max(0, standingBudget - standingText.length - 2)
              : options.budgetCharsOverride;
            recallOptions.budgetCharsOverride = innerBudget;
          }
        : undefined,
      onContextComposition:
        shouldReadStandingBlock
          ? (composition, renderedMemories) =>
              innerObserver?.({
                ...composition,
                context: standingText.length > 0
                  ? prefixStandingMemoryBlock(composition.context ?? "", standingText, standingBudget)
                  : composition.context,
              }, renderedMemories)
          : innerObserver,
    };
    // Forward the RESOLVED absolute deadline: a relative deadlineMs re-read
    // from recallStart downstream would restart the budget after the init
    // gate and standing reads already consumed part of it (#3514 review).
    if (clientDeadlineAtMs !== null) recallOptions.deadlineMs = clientDeadlineAtMs;
    try {
      const recallPromise = this.deps.recallInternal(prompt, sessionKey, recallOptions, caps, graphCaps);
      const configuredOuterMs = this.deps.config.recallOuterTimeoutMs ?? 75_000;
      // The client's own deadlineMs (issue #3499) bounds this entry race
      // too — phase-one work can stall outside every section budget. The
      // deadline resolved at method entry already deducts elapsed init and
      // standing-read time from the remaining budget here.
      const clientRemainingMs =
        clientDeadlineAtMs === null ? null : clientDeadlineTimerMs(clientDeadlineAtMs, Date.now());
      const RECALL_TIMEOUT_MS =
        clientRemainingMs === null
          ? configuredOuterMs
          : Math.min(configuredOuterMs > 0 ? configuredOuterMs : Number.POSITIVE_INFINITY, clientRemainingMs);
      if (RECALL_TIMEOUT_MS <= 0) {
        return prefixStandingMemoryBlock(await recallPromise, standingText, standingBudget);
      }

      let timeoutHandle: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise<string>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          // Mark BEFORE the synchronous abort(): abort-aware code rejecting
          // inside abort() reaches the catch with an AbortError, and only
          // this flag keeps it classified as a timeout. A caller abort that
          // already landed keeps its cancellation meaning — the late-firing
          // race timer must not reclassify it (#3514 review).
          if (!options.abortSignal?.aborted) outerTimeoutFired = true;
          abortController.abort();
          reject(new Error("recall timeout"));
        }, RECALL_TIMEOUT_MS);
      });

      let recallResult: string;
      try {
        recallResult = await Promise.race([recallPromise, timeoutPromise]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }

      // Observation-mode direct-answer tier (issue #518 slice 3c).
      // Runs after the user's recall already succeeded, fire-and-forget,
      // so annotation latency can never delay the caller's response.
      if (caps.recallDirectAnswer && sessionKey) {
        try {
          this.deps.enqueueDirectAnswerObservation(
            prompt,
            sessionKey,
            options.namespace?.trim() || undefined,
            options.principalOverride,
            caps,
            namespacesEnabled,
          );
        } catch (err) {
          log.debug(`direct-answer observation setup failed: ${err}`);
        }
      }

      return prefixStandingMemoryBlock(recallResult, standingText, standingBudget);
    } catch (err) {
      this.deps.logRecallFailure(err, options.traceId);
      this.deps.profiler.endTrace();
      // A fired client deadline is a timeout, not caller cancellation: the
      // caller still expects the degraded response, not "" (issue #3499).
      const deadlineFired = clientDeadlineFired || outerTimeoutFired;
      const missing = options.abortSignal?.aborted && !deadlineFired
        ? null
        : recallFailureComposition(
            deadlineFired && isAbortError(err) ? new Error("recall timeout") : err,
          );
      if (!missing) return "";
      if (standingText.length > 0) {
        missing.context = prefixStandingMemoryBlock(missing.context ?? "", standingText, standingBudget);
      }
      notifyContextComposition(options.onContextComposition, missing, (observerErr) => {
        log.warn("recall: context composition observer failed open", observerErr);
      });
      return composeRecallContext(missing);
    } finally {
      if (clientDeadlineHandle) clearTimeout(clientDeadlineHandle);
      options.abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  logRecallFailure(cause: unknown, traceId?: string): void {
    const now = Date.now();
    const errorMsg = cause instanceof Error ? cause.message : String(cause);
    const LOG_WINDOW_MS = 60_000;
    const idleSinceLastFailureMs = now - this.deps.lastRecallFailureAtMs;
    this.deps.lastRecallFailureAtMs = now;
    if (idleSinceLastFailureMs >= LOG_WINDOW_MS) {
      this.deps.suppressedRecallFailures = 0;
    }

    if (now - this.deps.lastRecallFailureLogAtMs >= LOG_WINDOW_MS) {
      const suffix =
        this.deps.suppressedRecallFailures > 0
          ? ` (suppressed ${this.deps.suppressedRecallFailures} similar failures in last minute)`
          : "";
      log.warn(`recall timed out or failed${traceId ? ` [${traceId}]` : ""}: ${errorMsg}${suffix}`);
      this.deps.lastRecallFailureLogAtMs = now;
      this.deps.suppressedRecallFailures = 0;
      return;
    }

    this.deps.suppressedRecallFailures += 1;
    log.debug(`recall timed out or failed (suppressed)${traceId ? ` [${traceId}]` : ""}: ${errorMsg}`);
  }

  queueEvalShadowRecall(
    record: Omit<EvalShadowRecallRecord, "schemaVersion">,
  ): void {
    if (!resolveEvalCapabilities(this.deps.config).evalHarness || !resolveEvalCapabilities(this.deps.config).evalShadowMode)
      return;
    this.deps.evalShadowWriteChain = this.deps.evalShadowWriteChain
      .catch(() => undefined)
      .then(async () => {
        try {
          await recordEvalShadowRecall({
            memoryDir: this.deps.config.memoryDir,
            evalStoreDir: this.deps.config.evalStoreDir,
            record: {
              schemaVersion: 1,
              ...record,
            },
          });
        } catch (err) {
          log.debug(`eval shadow recall write failed: ${err}`);
        }
      });
    this.deps.trackRecallBackgroundWrite(
      this.deps.evalShadowWriteChain,
      "eval shadow recall write",
    );
  }

  publishRecallResults(options: {
    title: string;
    results: QmdSearchResult[];
    sectionBuckets: RecallSectionBuckets;
    retrievalQuery: string;
    sessionKey: string | undefined;
    identityInjection?: {
      mode: IdentityInjectionMode | "none";
      injectedChars: number;
      truncated: boolean;
    };
    /**
     * Issue #1577 — per-recall trust map. When present, quarantined items
     * are filtered from injection on EVERY recall path (hot QMD, embedding
     * fallback, cold archive, recent) so a faithfulness-contradicted memory
     * cannot sneak in via a branch that bypasses trust scoring. The map is
     * also threaded to formatQmdResultEntries for the epistemic hedge.
     */
    trustByPath?: Map<string, TrustStageResultItem> | null;
    /**
     * #1952 — per-request effective state-view flag (per-call `stateView`
     * OR `recallStateViews` config, gated on change intent), computed once
     * in recallInternal and threaded here. The inject seam uses this flag
     * instead of rereading live config so a per-call `stateView: true`
     * still labels/widens when the global flag is false.
     */
    stateViewActive?: boolean;
    /**
     * #1952 — historical recall pin (epoch ms) for this call. Under a
     * pin, annotation must not discard a predecessor whose successor is
     * absent due to the asOf validity filter; see applyRecallStateViews.
     */
    asOfMs?: number;
  }): void {
    const sectionId = "memories";
    const trustByPath = options.trustByPath ?? null;
    const trusted = trustByPath
      ? options.results.filter((r) => !trustResultFor(trustByPath, r)?.quarantined)
      : options.results;
    // shortcut: runs after the top-K cut, so a dropped row leaves its slot empty;
    // move it before the cut if gated recalls come back too short.
    const reliable = resolveCapabilities(this.deps.config).recallConfidenceGate
      ? trusted.filter((r) => !isUnreliable(r.confidence))
      : trusted;
    if (reliable.length === 0 && trusted.length > 0) {
      this.deps.appendRecallSection(
        options.sectionBuckets,
        sectionId,
        `## ${options.title}\n\nMemories matched, but none is reliable enough to state as fact. ${UNKNOWN_UNLESS_ANSWERED}`,
      );
      return;
    }
    const injectable = applyRecallStateViews(
      reliable,
      options.retrievalQuery,
      this.deps.config,
      options.stateViewActive === true,
      options.asOfMs,
    );
    if (injectable.length === 0) return;

    // #2928 — packet-atomic final budgeting: under packet semantics (state
    // view active, no historical asOf pin) rows of one supersession packet
    // share their canonical packet root key, so the section coordinator's
    // character/token cap admits or drops the packet as a unit.
    const packetKeys =
      stateViewPacketActive(options.stateViewActive === true, options.asOfMs)
        ? stateViewPacketKeys(injectable)
        : [];

    const formatted = this.deps.recallResultFormatter.formatQmdResultEntries(
      options.title,
      injectable,
      options.sessionKey,
      trustByPath,
    );
    this.deps.appendRecallSection(
      options.sectionBuckets,
      sectionId,
      formatted.heading,
    );
    for (const [index, entry] of formatted.entries.entries()) {
      const result = injectable[index];
      if (!result) continue;
      const memoryId = this.deps.extractMemoryIdsFromResults([result])[0];
      this.deps.appendRecallSection(
        options.sectionBuckets,
        sectionId,
        entry,
        {
          atomic: true,
          ...(memoryId ? { memoryId } : {}),
          ...(result.path ? { memoryPath: result.path } : {}),
          ...(result.namespace ? { memoryNamespace: result.namespace } : {}),
          ...(packetKeys[index] && resultStateViewKey(result)
            ? { packetKey: packetKeys[index] }
            : {}),
        },
      );
    }
  }
}
