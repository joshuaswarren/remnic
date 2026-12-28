/**
 * Orchestrator-init coordinator — extracted from the orchestrator
 * (issue #1526, seam 22).
 *
 * Owns the startup lifecycle:
 *   - initialize(): directory/storage/alias/policy bring-up and the
 *     init gate that recall() awaits
 *   - deferredInitialize(): background QMD probe, warmup, caches, cron
 *     wiring, and the deferredReady gate
 *   - startupSearchSync(): the initial search-index reconciliation
 *
 * Behavior-preserving move from orchestrator.ts. The async init ORDERING
 * is part of the gateway_start contract — the move keeps every await in
 * place and mutates the orchestrator's own gate fields (initPromise,
 * deferredReady, resolveDeferredReady, deferredInitAbort,
 * deferredSyncSucceeded, …) through live get/set accessors, so
 * stop/start reuse of one Orchestrator instance behaves identically.
 */

import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { SmartBuffer } from "../buffer.js";
import { resolveIndexingCapabilities, resolveLocalLlmCapabilities, resolveMemoryLifecycleCapabilities, resolveNamespaceCapabilities, resolveQmdCapabilities, resolveRecallAuxiliaryCapabilities, resolveUtilityLearningCapabilities } from "../capabilities.js";
import { CompoundingEngine } from "../compounding/engine.js";
import type { ConversationIndexBackend } from "../conversation-index/backend.js";
import type { CorrectionService } from "../correction/correction-service.js";
import { EmbeddingFallback } from "../embedding-fallback.js";
import { ContentHashIndex, StorageManager } from "../index.js";
import { assertExternalWikiRootOutsideMemoryDirCanonical } from "../external-wiki-guard.js";
import { log } from "../logger.js";
import { migrateFromEngram } from "../migrate/from-engram.js";
import { NamespaceCatalog } from "../namespaces/catalog.js";
import { NamespaceSearchRouter } from "../namespaces/search.js";
import { NamespaceStorageRouter } from "../namespaces/storage.js";
import { NegativeExampleStore } from "../negative.js";
import { MaintenanceScheduler } from "./maintenance.js";
import { PolicyRuntimeManager, type RuntimePolicyValues } from "../policy-runtime.js";
import { LastRecallStore, RecallHandleHistoryStore, TierMigrationStatusStore } from "../recall-state.js";
import { RelevanceStore } from "../relevance.js";
import { NoopSearchBackend } from "../search/noop-backend.js";
import { StartupSearchSyncRunner } from "./startup-search-sync.js";
import type { SearchBackend } from "../search/port.js";
import { SessionObserverState } from "../session-observer-state.js";
import { SharedContextManager } from "../shared-context/manager.js";
import { HourlySummarizer } from "../summarizer.js";
import { TranscriptManager } from "../transcript.js";
import type { PluginConfig } from "../types.js";
import { type UtilityRuntimeValues, loadUtilityRuntimeValues } from "../utility-runtime.js";
import { WearablesService } from "../wearables/service.js";
import { warmRecallCaches } from "./recall-cache-warmup.js";
import type { RecallInternalDeps } from "./recall-internal-deps.js";
import { startupDiscoveryWithTimeout } from "./startup-collection-checks.js";
import type { SearchCollectionState } from "./orchestrator-helpers.js";
import type { MeetingsService } from "../meetings/service.js";
import {
  COMPACTION_SIGNAL_MAX_AGE_MS,
  defaultWorkspaceDir,
  qmdStartupCollectionCheckWithTimeout,
  qmdStartupCollectionChecksWithTimeout,
  rewarmUnknownQmdCollections,
} from "../orchestrator.js";

export interface OrchestratorInitDeps
  extends Pick<RecallInternalDeps, "isRecallSectionEnabled" | "getRecallSectionNumber"> {
  readonly buffer: SmartBuffer;
  readonly compounding?: CompoundingEngine;
  readonly config: PluginConfig;
  configuredNamespaceList(): string[];
  contentHashIndex: ContentHashIndex | null;
  readonly conversationIndexBackend?: ConversationIndexBackend;
  deferredInitAbort: AbortController | null;
  deferredInitialize(signal: AbortSignal): Promise<void>;
  deferredReady: Promise<void>;
  deferredSyncSucceeded: boolean;
  disposeSearchBackendIfNeeded(): Promise<void>;
  readonly embeddingFallback: EmbeddingFallback;
  getWearablesService(namespace?: string): WearablesService;
  getMeetingsService(namespace?: string): Promise<MeetingsService>;
  readonly handleHistory: RecallHandleHistoryStore;
  readonly lastRecall: LastRecallStore;
  maintenanceNamespaces(
    jobName?: string,
    budgetMode?: "cycle" | "unbounded",
  ): Promise<string[]>;
  readonly maintenanceScheduler: MaintenanceScheduler;
  readonly namespaceCatalog: NamespaceCatalog;
  readonly namespaceSearchRouter: NamespaceSearchRouter;
  readonly negatives: NegativeExampleStore;
  passiveCorrectionService(): CorrectionService;
  readonly policyRuntime: PolicyRuntimeManager;
  qmd: SearchBackend;
  readonly relevance: RelevanceStore;
  resolveDeferredReady: (() => void) | null;
  resolveInit: (() => void) | null;
  runtimePolicyValues: RuntimePolicyValues | null;
  readonly sessionObserver: SessionObserverState;
  readonly sharedContext?: SharedContextManager;
  readonly storage: StorageManager;
  readonly storageRouter: NamespaceStorageRouter;
  readonly summarizer: HourlySummarizer;
  readonly tierMigrationStatus: TierMigrationStatusStore;
  readonly transcript: TranscriptManager;
  utilityRuntimeValues: UtilityRuntimeValues | null;
  validateLocalLlmModel(): Promise<void>;
  wearablesAutoSyncHandle: { stop(): Promise<void> } | null;
}

export class OrchestratorInitCoordinator {
  private nextStartupEpoch = 0;
  private activeStartupEpoch: number | null = null;
  private startupClosed = false;
  private maintenanceNamespacesFlight:
    | { epoch: number; promise: Promise<string[]> }
    | undefined;
  private correctionCatalogFlight:
    | { epoch: number; promise: Promise<Awaited<ReturnType<NamespaceCatalog["listNamespaces"]>>> }
    | undefined;
  private recoveredCorrectionNamespaces = new Set<string>();
  private correctionRecoveryChain: Promise<void> = Promise.resolve();
  private startupEpochAbort:
    | { epoch: number; controller: AbortController }
    | undefined;
  private readonly startupStorageWrites = new Set<Promise<void>>();
  private readonly startupWarmups = new Set<Promise<void>>();
  /** Default-namespace collection state from the initialize() check,
   *  epoch-scoped so a retired lifecycle's outcome cannot leak into the next. */
  private startupDefaultCollection: { epoch: number; state: SearchCollectionState } | undefined;

  constructor(
    private readonly deps: OrchestratorInitDeps,
  ) {}

  /** Retire the current lifecycle without constructing a lazy coordinator. */
  retireStartupEpoch(): void {
    this.startupEpochAbort?.controller.abort();
    this.startupEpochAbort = undefined;
    this.startupClosed = true;
    this.activeStartupEpoch = null;
  }

  private async initializeStorage(storage: StorageManager): Promise<void> {
    const write = storage.ensureDirectories({ waitForEntityMigration: false });
    this.startupStorageWrites.add(write);
    try {
      await write;
    } finally {
      this.startupStorageWrites.delete(write);
    }
  }

  /** Keep a background warm-up visible to destroy(), so it never touches state/ after teardown. */
  private trackStartupWarmup(warmup: Promise<void>): void {
    this.startupWarmups.add(warmup);
    void warmup.finally(() => this.startupWarmups.delete(warmup));
  }

  /** Wait for background startup warm-ups; destroy() only, never the deferredReady gate. */
  async drainStartupWarmups(): Promise<void> {
    await Promise.allSettled([...this.startupWarmups]);
  }

  async drainEntityMigrations(): Promise<void> {
    await Promise.allSettled([...this.startupStorageWrites]);
    const drains = [this.deps.storage.drainEntityCanonicalIdMigration()];
    this.deps.storageRouter.forEachCachedStorage((storage) => {
      drains.push(storage.drainEntityCanonicalIdMigration());
    });
    await Promise.all(drains);
  }

  private beginStartupEpoch(): number {
    this.startupEpochAbort?.controller.abort();
    this.startupEpochAbort = undefined;
    // A replacement lifecycle owns new deferred work. Abort the previous
    // controller before replacing it so stale warmup/cache/cron phases cannot
    // continue after a same-instance re-initialize.
    this.deps.deferredInitAbort?.abort();
    this.deps.deferredInitAbort = null;
    this.deps.deferredSyncSucceeded = false;
    const epoch = ++this.nextStartupEpoch;
    this.startupEpochAbort = { epoch, controller: new AbortController() };
    this.activeStartupEpoch = epoch;
    this.startupClosed = false;
    this.maintenanceNamespacesFlight = undefined;
    this.correctionCatalogFlight = undefined;
    this.startupDefaultCollection = undefined;
    this.recoveredCorrectionNamespaces = new Set<string>();
    this.correctionRecoveryChain = Promise.resolve();
    return epoch;
  }

  private currentOrNewStartupEpoch(): number | null {
    if (this.startupClosed) return null;
    return this.activeStartupEpoch ?? this.beginStartupEpoch();
  }

  private isCurrentStartupEpoch(epoch: number): boolean {
    return !this.startupClosed && this.activeStartupEpoch === epoch;
  }

  private startupEpochSignal(epoch: number): AbortSignal | undefined {
    return this.startupEpochAbort?.epoch === epoch
      ? this.startupEpochAbort.controller.signal
      : undefined;
  }

  private linkedEpochAbortController(
    epoch: number,
    externalSignal?: AbortSignal,
  ): { controller: AbortController; dispose(): void } {
    const controller = new AbortController();
    const signals = [this.startupEpochSignal(epoch), externalSignal]
      .filter((signal): signal is AbortSignal => signal !== undefined);
    const abort = () => controller.abort();
    for (const signal of signals) {
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
    return {
      controller,
      dispose: () => {
        for (const signal of signals) signal.removeEventListener("abort", abort);
      },
    };
  }

  private async probeForStartupEpoch(
    epoch: number,
    externalSignal?: AbortSignal,
  ): Promise<boolean> {
    const abort = this.linkedEpochAbortController(epoch, externalSignal);
    try {
      if (!this.isCurrentStartupEpoch(epoch) || abort.controller.signal.aborted) return false;
      return await this.deps.qmd.probe({ signal: abort.controller.signal });
    } finally {
      abort.dispose();
    }
  }

  private maintenanceNamespacesFlightFor(epoch: number): Promise<string[]> {
    if (this.maintenanceNamespacesFlight?.epoch === epoch) {
      return this.maintenanceNamespacesFlight.promise;
    }
    const promise = Promise.resolve().then(() => {
      if (!this.isCurrentStartupEpoch(epoch)) return [];
      return this.deps.maintenanceNamespaces();
    });
    this.maintenanceNamespacesFlight = { epoch, promise };
    void promise.catch(() => {
      if (
        this.isCurrentStartupEpoch(epoch) &&
        this.maintenanceNamespacesFlight?.epoch === epoch &&
        this.maintenanceNamespacesFlight.promise === promise
      ) {
        this.maintenanceNamespacesFlight = undefined;
      }
    });
    return promise;
  }

  private correctionCatalogFlightFor(
    epoch: number,
  ): Promise<Awaited<ReturnType<NamespaceCatalog["listNamespaces"]>>> {
    if (!this.isCurrentStartupEpoch(epoch)) {
      return Promise.resolve([]);
    }
    if (this.correctionCatalogFlight?.epoch === epoch) {
      return this.correctionCatalogFlight.promise;
    }
    const promise = Promise.resolve().then(() => {
      if (!this.isCurrentStartupEpoch(epoch)) return [];
      return this.deps.namespaceCatalog.listNamespaces();
    });
    this.correctionCatalogFlight = { epoch, promise };
    return promise;
  }

  private enqueueCorrectionRecovery(epoch: number, namespaces: Iterable<string>): Promise<void> {
    if (!this.isCurrentStartupEpoch(epoch)) return Promise.resolve();
    const unrecovered = [...new Set(namespaces)].filter(
      (namespace) => !this.recoveredCorrectionNamespaces.has(namespace),
    );
    if (unrecovered.length === 0) return this.correctionRecoveryChain;
    for (const namespace of unrecovered) this.recoveredCorrectionNamespaces.add(namespace);

    this.correctionRecoveryChain = this.correctionRecoveryChain.then(async () => {
      if (!this.isCurrentStartupEpoch(epoch)) return;
      try {
        const recovered = await this.deps.passiveCorrectionService().recoverStaleApplyingPlans(
          unrecovered,
        );
        if (recovered > 0) {
          log.info(`correction: recovered ${recovered} stale applying plan(s) on startup`);
        }
      } catch (staleErr) {
        log.debug(`correction: stale-plan recovery skipped: ${staleErr instanceof Error ? staleErr.message : String(staleErr)}`);
      }
    });
    return this.correctionRecoveryChain;
  }

  private async startupNamespaces(epoch: number): Promise<{ namespaces: string[]; complete: boolean }> {
    if (!this.isCurrentStartupEpoch(epoch)) {
      return { namespaces: this.deps.configuredNamespaceList(), complete: false };
    }
    if (!resolveNamespaceCapabilities(this.deps.config).namespaces) {
      return { namespaces: [this.deps.config.defaultNamespace], complete: true };
    }
    const discovery = await startupDiscoveryWithTimeout(
      () => this.maintenanceNamespacesFlightFor(epoch),
      this.deps.configuredNamespaceList(),
    );
    return { namespaces: discovery.value, complete: discovery.complete };
  }

  async initialize(): Promise<void> {
    const epoch = this.beginStartupEpoch();
    // Recreate the deferred-ready gate on every initialize() call.
    // The same Orchestrator instance may be reused across stop/start cycles
    // (src/index.ts does this). Without this reset, the second cycle's
    // `await orchestrator.deferredReady` resolves immediately (already settled
    // from the first cycle) while the new deferredInitialize() is still running.
    let resolveDeferred: (() => void) | undefined;
    this.deps.deferredReady = new Promise<void>((resolve) => {
      resolveDeferred = () => resolve();
      this.deps.resolveDeferredReady = resolveDeferred;
    });
    const settleOwnDeferredReady = () => {
      if (this.deps.resolveDeferredReady === resolveDeferred) {
        this.deps.resolveDeferredReady = null;
      }
      resolveDeferred?.();
    };
    const exitIfStale = () => {
      if (this.isCurrentStartupEpoch(epoch)) return false;
      if (this.startupClosed && this.deps.resolveInit) {
        this.deps.resolveInit();
        this.deps.resolveInit = null;
      }
      settleOwnDeferredReady();
      return true;
    };

    try {
      await migrateFromEngram({
        quiet: true,
        logger: (message) => log.info(message),
      });
      await this.deps.storage.loadAliases();
      if (exitIfStale()) return;
      await this.initializeStorage(this.deps.storage);
      await Promise.all(
        this.deps.config.externalWikis.map((wiki) =>
          assertExternalWikiRootOutsideMemoryDirCanonical(
            this.deps.config.memoryDir,
            wiki.rootDir,
          ),
        ),
      );
      if (resolveNamespaceCapabilities(this.deps.config).namespaces) {
        const namespaces = new Set<string>([
          this.deps.config.defaultNamespace,
          this.deps.config.sharedNamespace,
          ...this.deps.config.namespacePolicies.map((p) => p.name),
        ]);
        for (const ns of namespaces) {
          const sm = await this.deps.storageRouter.storageFor(ns);
          await sm.loadAliases().catch(() => undefined);
          if (exitIfStale()) return;
          await this.initializeStorage(sm);
        }
        // Explicitly seed the catalog with all configured namespaces at startup
        // (round 6, cursor Medium — NBLlR). The storageFor loop above fires the
        // router's onResolve hook, but a warm router cache (reused instance
        // across stop/start) can skip onResolve, leaving policy namespaces absent
        // from the live catalog until an operator runs `rebuild --apply`. This
        // call is cheap, idempotent, and best-effort: a catalog failure must
        // never break initialization (rule #13, #40).
        if (exitIfStale()) return;
        await this.deps.namespaceCatalog.registerConfiguredNamespaces().catch(() => undefined);
        if (exitIfStale()) return;
      }
      // #1713 Item 2: recover stale `applying` correction plans left behind
      // by a process that died mid-apply. The raw catalog flight is per-startup
      // epoch: fallback recovery stays bounded, while a guarded late result can
      // recover dynamic plans without restarting any QMD work.
      try {
        const correctionNamespaces = new Set(this.deps.configuredNamespaceList());
        if (this.deps.namespaceCatalog.enabled) {
          try {
            const catalogFlight = this.correctionCatalogFlightFor(epoch);
            const catalogDiscovery = await startupDiscoveryWithTimeout(
              () => catalogFlight,
              [],
            );
            for (const rec of catalogDiscovery.value) {
              correctionNamespaces.add(rec.namespace);
            }
            if (!catalogDiscovery.complete) {
              void catalogFlight.then(
                (records) => {
                  if (!this.isCurrentStartupEpoch(epoch)) return;
                  void this.enqueueCorrectionRecovery(
                    epoch,
                    records.map((record) => record.namespace),
                  );
                },
                () => undefined,
              );
            }
          } catch { /* best-effort */ }
        }
        await this.enqueueCorrectionRecovery(epoch, correctionNamespaces);
      } catch (staleErr) {
        log.debug(`correction: stale-plan recovery skipped: ${staleErr instanceof Error ? staleErr.message : String(staleErr)}`);
      }
      if (exitIfStale()) return;
      await this.deps.relevance.load();
      await this.deps.negatives.load();
      await this.deps.lastRecall.load();
      await this.deps.handleHistory.load();
      await this.deps.tierMigrationStatus.load();
      await this.deps.sessionObserver.load();
      this.deps.runtimePolicyValues = await this.deps.policyRuntime.loadRuntimeValues();
      this.deps.utilityRuntimeValues = await loadUtilityRuntimeValues({
        memoryDir: this.deps.config.memoryDir,
        memoryUtilityLearningEnabled: resolveUtilityLearningCapabilities(this.deps.config).memoryUtilityLearning,
        promotionByOutcomeEnabled: resolveUtilityLearningCapabilities(this.deps.config).promotionByOutcome,
      });

      // Initialize the content-hash dedup index from the corpus-AUTHORITATIVE
      // rebuild (issue #1909 review round 12) rather than a raw, possibly-stale
      // fact-hashes.txt load — the orchestrator dedup layer and StorageManager
      // share this one instance so a crash before a deferred batch save cannot
      // leave the restart's dedup blind to a durable fact.
      if (resolveRecallAuxiliaryCapabilities(this.deps.config).factDeduplication) {
        try {
          this.deps.contentHashIndex = await this.deps.storage.getAuthoritativeFactHashIndex();
          log.info(
            `content-hash dedup: rebuilt authoritative index with ${this.deps.contentHashIndex.size} hashes`,
          );
        } catch (err) {
          // PR #2016: the locked corpus rebuild could not run at init (transient
          // cross-process contention). Pre-warm with the shared instance instead
          // of failing init; the dedup consumers gate a MISS on
          // isFactContentHashAuthoritative() and confirm against the corpus until
          // a later rebuild acquires the lock.
          this.deps.contentHashIndex = await this.deps.storage.getSharedFactHashIndex();
          log.warn(
            `content-hash dedup: authoritative rebuild deferred at init (${err instanceof Error ? err.message : String(err)}); ` +
              `using the shared index, will retry the locked rebuild on next use`,
          );
        }
      }
      if (exitIfStale()) return;
      await this.deps.transcript.initialize();
      if (exitIfStale()) return;
      await this.deps.summarizer.initialize();
      if (exitIfStale()) return;
      if (this.deps.sharedContext) {
        await this.deps.sharedContext.ensureStructure();
        if (exitIfStale()) return;
      }
      if (this.deps.compounding) {
        await this.deps.compounding.ensureDirs();
        if (exitIfStale()) return;
      }

      // Buffer and compaction cleanup are fast and needed for basic operation —
      // load them before the init gate so turn buffering works immediately.
      try {
        await this.deps.buffer.load();
      } catch (bufErr) {
        log.error(
          `buffer.load() failed (init gate will still open): ${bufErr}`,
        );
        this.deps.buffer.resetToEmpty();
      }
      if (exitIfStale()) return;
      if (resolveRecallAuxiliaryCapabilities(this.deps.config).compactionReset) {
        try {
          const wsDir = this.deps.config.workspaceDir || defaultWorkspaceDir();
          const files = await readdir(wsDir).catch(() => [] as string[]);
          for (const f of files) {
            if (!f.startsWith(".compaction-reset-signal-")) continue;
            const fp = path.join(wsDir, f);
            const s = await stat(fp).catch(() => null);
            if (s && Date.now() - s.mtimeMs >= COMPACTION_SIGNAL_MAX_AGE_MS) {
              await unlink(fp).catch(() => {});
              log.debug(`initialize: removed stale compaction signal ${f}`);
            }
          }
        } catch (err) {
          log.debug("initialize: stale signal sweep failed:", err);
        }
      }

      // QMD probe + collection check: determines the final QMD state (real
      // client vs NoopSearchBackend). Must complete BEFORE the init gate opens
      // so that recall() — which awaits initPromise — always observes the final
      // QMD state. Without this ordering, a concurrent recall() could read
      // this.deps.qmd while it's still the real client, then get errors when
      // deferredInitialize() swaps it to NoopSearchBackend mid-query.
      try {
        const available = await this.probeForStartupEpoch(epoch);
        if (available) {
          log.info(`Search backend: available ${this.deps.qmd.debugStatus()}`);
          // Ensure collections at startup for the catalog-union namespace set, not
          // just the configured set (issue #1499 sweep, same class as NHZEV): a
          // dynamic namespace that exists only in the persisted catalog must have
          // its QMD collection checked/ensured on boot so recall against it works
          // after a restart. `registerConfiguredNamespaces()` already seeded the
          // catalog above, so `maintenanceNamespaces()` is readable here; it falls
          // back to the configured set on any catalog read failure.
          const namespaceCapabilities = resolveNamespaceCapabilities(this.deps.config).namespaces;
          const discovery = await this.startupNamespaces(epoch);
          if (!this.isCurrentStartupEpoch(epoch)) {
            log.debug("startup collection check skipped for a retired startup epoch");
          } else {
            const checks = discovery.namespaces.map(async (namespace) => {
              const epochAbort = this.linkedEpochAbortController(epoch);
              try {
                const state = await qmdStartupCollectionCheckWithTimeout(
                  namespaceCapabilities
                    ? this.deps.namespaceSearchRouter.ensureNamespaceCollection(
                        namespace,
                        { signal: epochAbort.controller.signal },
                      )
                    : this.deps.qmd.ensureCollection(
                        this.deps.config.memoryDir,
                        this.deps.config.qmdCollection,
                        { signal: epochAbort.controller.signal },
                      ),
                  epochAbort.controller,
                  namespace,
                );
                return { namespace, state };
              } finally {
                epochAbort.dispose();
              }
            });
            const states = await qmdStartupCollectionChecksWithTimeout(checks, discovery.namespaces);
            if (!this.isCurrentStartupEpoch(epoch)) {
              log.debug("startup collection-check batch completed for a retired startup epoch");
            } else {
              const defaultState =
                states.find(
                  (entry) => entry.namespace === this.deps.config.defaultNamespace,
                )?.state ?? "unknown";
              this.startupDefaultCollection = { epoch, state: defaultState };
              if (defaultState === "missing") {
                await this.deps.disposeSearchBackendIfNeeded();
                if (!this.isCurrentStartupEpoch(epoch)) {
                  log.debug("startup collection-check disposal completed for a retired startup epoch");
                } else {
                  this.deps.qmd = new NoopSearchBackend();
                  log.warn(
                    "Search collection missing for Remnic memory store; disabling search retrieval for this runtime (fallback retrieval remains enabled)",
                  );
                }
              } else if (defaultState === "unknown") {
              log.warn(
                "Search collection check unavailable; keeping search retrieval enabled for fail-open behavior",
              );
            } else if (defaultState === "skipped") {
              log.debug(
                "Search collection check skipped (remote or daemon-only mode)",
              );
            }
            for (const entry of states) {
              if (entry.namespace === this.deps.config.defaultNamespace) continue;
              if (entry.state === "missing") {
                log.warn(
                  `Search collection missing for namespace '${entry.namespace}'; namespace retrieval will fail open to non-search paths`,
                );
              }
            }
            // Issue #3800: namespaces still `unknown` after the batch (the check
            // exceeded the budget on a loaded boot) re-ensure in the background
            // once the gate is open, so restarts never leave a cold/empty recall
            // window. Fail-open search already serves; this only completes the
            // state on the same client, so there is no backend-swap race.
            const unknownNamespaces =
              defaultState === "missing"
                ? []
                : states
                    .filter((entry) => entry.state === "unknown")
                    .map((entry) => entry.namespace);
            if (unknownNamespaces.length > 0) {
              log.warn(
                `QMD startup collection check left ${unknownNamespaces.length} namespace(s) unknown; re-warming in the background: ${unknownNamespaces.join(", ")}`,
              );
              void rewarmUnknownQmdCollections(
                unknownNamespaces,
                async (namespace, checkSignal) => {
                  if (!this.isCurrentStartupEpoch(epoch)) return "skipped";
                  const epochAbort = this.linkedEpochAbortController(
                    epoch,
                    checkSignal,
                  );
                  try {
                    // The router's cached record may settle `unknown` from the
                    // failed startup check; rewarmNamespaceCollection re-runs
                    // the backend ensure on the cached instance in place
                    // (issue #3800 review: ensureNamespaceCollection would
                    // return the cached state without probing the backend).
                    return namespaceCapabilities
                      ? await this.deps.namespaceSearchRouter.rewarmNamespaceCollection(
                          namespace,
                          { signal: epochAbort.controller.signal },
                        )
                      : await qmdStartupCollectionCheckWithTimeout(
                          this.deps.qmd.ensureCollection(
                            this.deps.config.memoryDir,
                            this.deps.config.qmdCollection,
                            { signal: epochAbort.controller.signal },
                          ),
                          epochAbort.controller,
                          namespace,
                        );
                  } finally {
                    epochAbort.dispose();
                  }
                },
              )
                .then((results) => {
                  for (const entry of results) {
                    if (entry.state === "present") {
                      log.info(
                        `QMD collection re-warm completed for '${entry.namespace}'; search fully warmed after the cold start`,
                      );
                    } else {
                      log.warn(
                        `QMD collection re-warm for '${entry.namespace}' settled ${entry.state}; recall continues fail-open`,
                      );
                    }
                  }
                })
                .catch((err) => {
                  log.warn(`QMD post-gate re-warm pass failed (non-fatal): ${err}`);
                });
            }
            }
          }
        } else if (this.deps.qmd instanceof NoopSearchBackend) {
          log.debug(`Search backend: noop (search intentionally disabled)`);
        } else {
          log.warn(`Search backend: not available ${this.deps.qmd.debugStatus()}`);
        }
      } catch (err) {
        log.error(`QMD probe/collection check failed (non-fatal): ${err}`);
      }
      if (exitIfStale()) return;

      // Open the init gate — essential state (storage, aliases, relevance,
      // transcript, summarizer, buffer) is loaded AND QMD state is finalized
      // (probe + collection check complete, NoopSearchBackend swap done if
      // needed). Warmup, sync, caches, and remaining heavy operations run in
      // the background after this point via deferredInitialize().
      if (this.deps.resolveInit) {
        this.deps.resolveInit();
        this.deps.resolveInit = null;
        log.info("init gate opened (essential state + QMD state loaded)");
      }

      // Deferred init: QMD sync, warmup, conversation index, caches, cron.
      // Runs in background so gateway_start returns fast. On low-power hardware
      // (Umbrel, RPi) QMD warmup/sync alone can take 30-60s and cause gateway
      // restart loops when they block the startup path. See issue #462.
      // Note: QMD probe + collection check (including NoopSearchBackend swap)
      // already ran above before the init gate, so this.deps.qmd is finalized.
      //
      // Capture the resolver by value so a concurrent re-initialize() cannot
      // overwrite this.deps.resolveDeferredReady before .finally() runs — that would
      // cause the first cycle's .finally() to resolve the *second* cycle's
      // promise prematurely while leaving the first cycle's promise pending.
      if (this.deps.resolveDeferredReady === resolveDeferred) {
        this.deps.resolveDeferredReady = null;
      }
      this.deps.deferredInitAbort = new AbortController();
      this.deps.deferredInitialize(this.deps.deferredInitAbort.signal)
        .catch((err) => {
          log.error(`deferred initialization failed (non-fatal): ${err}`);
        })
        .finally(async () => {
          await this.drainEntityMigrations();
          settleOwnDeferredReady();
        });
    } catch (err) {
      // Resolve both gates so callers never hang on permanently-pending promises
      // after catching the initialize() error:
      //
      // - initPromise: recall(), generateDaySummary(), etc. await this as a
      //   readiness gate with a 15s timeout. Leaving it pending means every
      //   subsequent call pays that timeout penalty.
      //
      // - deferredReady: CLI callers await this for full QMD readiness. Without
      //   resolution it hangs forever since deferredInitialize() never ran.
      if ((this.isCurrentStartupEpoch(epoch) || this.startupClosed) && this.deps.resolveInit) {
        this.deps.resolveInit();
        this.deps.resolveInit = null;
      }
      settleOwnDeferredReady();
      throw err;
    }
  }

  async deferredInitialize(signal: AbortSignal): Promise<void> {
    const epoch = this.currentOrNewStartupEpoch();
    if (epoch === null) return;
    const lifecycleCaps = resolveMemoryLifecycleCapabilities(this.deps.config);

    // Sync QMD index with current disk state so recall finds recently-written
    // facts. Without this, the index stays stale from the last extraction-
    // triggered update — which can be days ago if the daemon restarted without
    // new extractions. This is the root cause of "0 memories" recall results
    // despite thousands of facts on disk.
    //
    // The corpus-wide update is deliberately NOT awaited here (#3518): the
    // probe and collection ensure already ran in initialize(), the model
    // warm-up below is the last thing deferredReady waits on, and the update
    // runs after the ready mark under the server retry loop, which sees
    // deferredSyncSucceeded === false and calls startupSearchSync. The index
    // lands atomically, so recall serves the previous index until the update
    // commits rather than holding readiness for a full reindex.
    if (this.deps.qmd.isAvailable() && !resolveQmdCapabilities(this.deps.config).qmdMaintenance) {
      // Available backend with maintenance disabled — no corpus update is
      // owed, but probe availability alone is not sync-done: an "unknown"
      // ensure must not stamp success, or ensureSearchReady would skip
      // collection re-verification. Only a verified ensure — "present" or
      // explicit "skipped" — disarms the retry loop.
      const collection = this.startupDefaultCollection;
      if (
        collection?.epoch === epoch &&
        (collection.state === "present" || collection.state === "skipped")
      ) {
        this.deps.deferredSyncSucceeded = true;
      }
    }
    // Otherwise the flag stays false and the retry loop owns the
    // sync: the corpus update when maintenance is on, backend recovery when
    // the probe failed.

    // But only remnic-server runs a retry loop (#3525): the OpenClaw service,
    // `remnic` CLI invocations, and the bench adapter drive Orchestrator
    // directly, so their index would go stale after the update left this
    // awaited path. Fire the same startupSearchSync once the ready mark
    // settles — registered now so a deferred-init failure still gets the
    // update — and record the success in the shared flag, so a server retry
    // that races in sees the same bookkeeping either direction. Only the
    // sync run itself joins startupWarmups: the deferredReady-derived outer
    // promise would make drainStartupWarmups() wait on the ready gate that
    // destroy() must not touch, while the abort signal already cancels the
    // run.
    void this.deps.deferredReady.then(async () => {
      if (signal.aborted
          || !resolveQmdCapabilities(this.deps.config).qmdMaintenance
          || this.deps.deferredSyncSucceeded) return;
      try {
        const sync = this.startupSearchSync(signal);
        this.trackStartupWarmup(sync.then(() => undefined, () => undefined));
        // deferredSyncSucceeded is published by the shared run itself when it
        // completes for a current epoch — including a run this fire joined —
        // so no duplicate `qmd update` can be queued behind a success.
        await sync;
      } catch (err) {
        log.warn(`post-ready QMD sync failed (non-fatal): ${err}`);
      }
    });

    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;

    // Build the default namespace's authoritative fact-hash index now, in the
    // background. The first explicit save otherwise pays the whole hot+cold
    // corpus rebuild (measured 3.1 s CPU, 11 to 33 s wall on jarvis-ml). A save
    // that arrives mid-build joins this same in-flight promise inside
    // StorageManager, so the rebuild never runs twice. Not awaited: the
    // deferredReady gate must not wait on it, and a failure only means the first
    // save builds the index itself, as before.
    const factHashWarm = (async () => {
      const storage = await this.deps.storageRouter.storageFor(this.deps.config.defaultNamespace);
      await storage.isFactContentHashAuthoritative();
    })().catch((err) => {
      log.debug(`fact-hash index startup warm-up failed (non-fatal): ${err}`);
    });
    // Tracked apart from startupStorageWrites: destroy() waits for it so the
    // rebuild never touches state/ after teardown, but the deferredReady gate
    // (which drains startupStorageWrites) must not.
    this.trackStartupWarmup(factHashWarm);

    // Warmup: run cheap searches to pre-load QMD embedding models and the
    // embedding-fallback JSON index so the first real recall is fast.
    const warmupPromises: Promise<void>[] = [];
    if (this.deps.qmd.isAvailable()) {
      log.info("QMD warmup: pre-loading models with a test search");
      warmupPromises.push(
        this.deps.qmd
          .search("warmup", this.deps.config.qmdCollection, 1, undefined, { signal })
          .then(() => {
            log.info("QMD warmup: complete");
          })
          .catch((err) => {
            log.debug(`QMD warmup search failed (non-fatal): ${err}`);
          }),
      );
    }
    if (resolveMemoryLifecycleCapabilities(this.deps.config).embeddingFallback) {
      warmupPromises.push(
        this.deps.embeddingFallback
          .isAvailable()
          .then(async (ok) => {
            const mismatch = ok ? await this.deps.embeddingFallback.indexMismatch() : null;
            if (mismatch) {
              log.warn(
                `Embedding fallback is off: ${mismatch}. Set embeddingFallbackModel to match, or move the old index away to start a new one.`,
              );
              return;
            }
            log.info(
              `Embedding fallback warmup: ${ok ? "available" : "unavailable (no provider)"}`,
            );
          })
          .catch((err) => {
            log.debug(`Embedding fallback warmup failed (non-fatal): ${err}`);
          }),
      );
    }
    await Promise.all(warmupPromises);
    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;

    // Pre-warm knowledge index, memory, and entity caches.
    // Awaited so callers of `deferredReady` can rely on warmups being complete
    // and shutdown sequencing does not race with in-flight cache builds.
    const cacheWarmups: Promise<void>[] = [];
    if (resolveRecallAuxiliaryCapabilities(this.deps.config).knowledgeIndex) {
      cacheWarmups.push(
        (async () => {
          try {
            const t0 = Date.now();
            await this.deps.storage.buildKnowledgeIndex(this.deps.config);
            log.info(`Knowledge Index warmup: complete in ${Date.now() - t0}ms`);
          } catch (err) {
            log.debug(`Knowledge Index warmup failed (non-fatal): ${err}`);
          }
        })(),
      );
    }
    cacheWarmups.push(this.deps.storage.readAllMemories().then(() => {}).catch(() => {}));
    cacheWarmups.push(this.deps.storage.readAllEntityFiles().then(() => {}).catch(() => {}));
    await Promise.all(cacheWarmups);
    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;

    // Load the rest of what a first recall needs, now that the corpus is cached.
    // Not awaited, like the fact-hash build: the ready gate must not wait on a
    // corpus read, and a recall that arrives meanwhile joins the load in flight.
    // Recall reads through the router's storage, not the primary one above.
    this.trackStartupWarmup(
      (async () => {
        const recallStorage = await this.deps.storageRouter.storageFor(this.deps.config.defaultNamespace);
        await warmRecallCaches(this.deps, recallStorage, signal);
      })().catch((err) => {
        log.debug(`recall cache warmup failed (non-fatal): ${err}`);
      }),
    );

    if (resolveIndexingCapabilities(this.deps.config).conversationIndex && this.deps.conversationIndexBackend) {
      try {
        const init = await this.deps.conversationIndexBackend.initialize();
        if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;
        if (!init.enabled) {
          this.deps.config.conversationIndexEnabled = false;
        }
        if (init.logLevel === "info") {
          log.info(init.message);
        } else if (init.logLevel === "warn") {
          log.warn(init.message);
        } else {
          log.debug(init.message);
        }
      } catch (err) {
        if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;
        log.error(`Conversation index initialization failed (non-fatal): ${err}`);
        this.deps.config.conversationIndexEnabled = false;
      }
    }

    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;

    if (resolveLocalLlmCapabilities(this.deps.config).localLlm) {
      try {
        await this.deps.validateLocalLlmModel();
      } catch (err) {
        log.error(`Local LLM validation failed (non-fatal): ${err}`);
      }
    }

    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;

    // Await cron auto-registration so callers that `await deferredReady` can
    // rely on cron jobs being registered when it resolves. Without this, the
    // fire-and-forget pattern lets deferredReady settle while cron writes are
    // still in flight. Errors are non-fatal — catch individually.
    // Auto-register every cron job in one pass. Each registration is gated
    // by its config flag inside the scheduler and individually non-fatal
    // (issue #1526 PR1 — moved to MaintenanceScheduler).
    await this.deps.maintenanceScheduler.autoRegisterCrons(signal);

    // First-start lifecycle migration (issue #686 retention-completion).
    // When lifecyclePolicyEnabled is true and the memoryDir has never been
    // touched by the lifecycle policy, run a one-time rate-limited demotion
    // sweep (capped at 50 demotions) so the hot tier isn't flooded on the
    // first real cron pass. Non-fatal — a failure here must not break init.
    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;
    if (lifecycleCaps.lifecyclePolicy && resolveQmdCapabilities(this.deps.config).qmdTierMigration) {
      try {
        const { runFirstStartMigration } = await import("../maintenance/first-start-migration.js"
        );
        if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;
        const result = await runFirstStartMigration({
          storage: this.deps.storage,
          config: this.deps.config,
          qmd: this.deps.qmd,
          hotCollection: this.deps.config.qmdCollection,
          coldCollection: this.deps.config.qmdColdCollection,
          signal,
        });
        if (!result.skipped) {
          log.info(
            `first-start lifecycle migration: demoted ${result.demotedCount} of ${result.candidateCount} candidates (cap=${result.cappedAt})`,
          );
        } else {
          log.debug(`first-start lifecycle migration skipped: ${result.skipReason}`);
        }
      } catch (err) {
        log.warn(`first-start lifecycle migration failed (non-fatal): ${err}`);
      }
    }

    // Wearables auto-sync: in-process periodic transcript refresh for
    // long-lived hosts (default on). Today's transcript keeps growing
    // while the wearable records; a once-per-local-day deep pass picks
    // up late uploads and provider re-processing. Static config gate —
    // sources can't appear at runtime, so checking once here is safe.
    // The timer is unref'd, so one-shot CLI runs exit naturally without
    // ever ticking; idempotent across stop/start cycles via the handle
    // guard. Non-fatal: a failure to start must not break init.
    if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;
    if (
      !this.deps.wearablesAutoSyncHandle &&
      this.deps.config.wearables.enabled &&
      this.deps.config.wearables.autoSyncEnabled &&
      Object.values(this.deps.config.wearables.sources).some((source) => source.enabled)
    ) {
      try {
        const { startWearablesAutoSync } = await import("../wearables/auto-sync.js");
        // Re-check after the await: destroy() may have aborted while
        // the import was in flight, having found no handle to stop —
        // starting now would leave a live interval on a destroyed
        // orchestrator (Cursor review on PR #1464). Handle creation
        // below is synchronous, so no further window exists.
        if (signal.aborted || !this.isCurrentStartupEpoch(epoch)) return;
        this.deps.wearablesAutoSyncHandle = startWearablesAutoSync(
          {
            intervalMinutes: this.deps.config.wearables.autoSyncIntervalMinutes,
            days: this.deps.config.wearables.autoSyncDays,
            deepDays: this.deps.config.wearables.autoSyncDeepDays,
            ...(this.deps.config.wearables.timezone !== undefined
              ? { timezone: this.deps.config.wearables.timezone }
              : {}),
          },
          {
            // The shared wearables service fires its own meeting tail-step hook
            // (wired in workspace-ops), so both this auto-sync path and the
            // manual sync path rebuild affected meetings — no per-adapter fan-out.
            sync: (options) => this.deps.getWearablesService().sync(options),
            enabledSourceCount: () => this.deps.getWearablesService().enabledSourceCount(),
            log: {
              info: (message) => log.info(message),
              warn: (message) => log.warn(message),
            },
          },
        );
        log.info(
          `wearables auto-sync started: every ${this.deps.config.wearables.autoSyncIntervalMinutes}m over ${this.deps.config.wearables.autoSyncDays}d (deep ${this.deps.config.wearables.autoSyncDeepDays}d daily)`,
        );
      } catch (err) {
        const { displayErrorDetail } = await import("../runtime/better-sqlite.js");
        log.warn(
          `wearables auto-sync failed to start (non-fatal): ${displayErrorDetail(err)}`,
        );
      }
    }

    log.info("orchestrator initialized (full — deferred steps complete)");
  }
  /**
   * Readiness level of startupSearchSync (#3518): probe, catalog-union
   * collection ensure, and the missing-collection noop swap — WITHOUT the
   * corpus-wide index update. The awaited ready path and the warm-up gate use
   * this so readiness waits only on the probe, the collection and the model
   * warm-up; the corpus update runs after ready under the server retry loop
   * via startupSearchSync. Returns true when the backend is usable for
   * warm-up search, false while unavailable, retired, or noop-disposed.
   */
  async startupSearchReadySync(signal?: AbortSignal): Promise<boolean> {
    return this.searchSync().startupSearchReadySync(signal);
  }

  /**
   * Freshness-dependent one-shot entry point (#3525): joins the shared
   * startupSearchSync when this lifecycle still owes a corpus sync, so a
   * caller that needs a fresh index — the `remnic` one-shot diagnostic
   * commands, an OpenClaw boot — waits for the same update the post-ready
   * fire started instead of querying a stale index and aborting the run in
   * flight. Resolves true when the index is already synced or no sync is
   * owed (maintenance disabled); false when the joined sync failed.
   */
  async joinStartupSearchSync(signal?: AbortSignal): Promise<boolean> {
    return this.searchSync().joinStartupSearchSync(signal);
  }

  /**
   * Namespace-aware startup search sync. Re-probes QMD, ensures collections
   * (namespace-aware when namespacesEnabled), runs update, and warms up search.
   * Designed for server retry paths that run after the deferred init completes
   * when QMD was not available during initial startup — and, since #3518, for
   * the post-ready corpus update the deferred path no longer awaits.
   *
   * Accepts an optional AbortSignal so callers can interrupt the sync during
   * shutdown. The signal is checked between phases and forwarded into the QMD
   * update and warmup search calls so a long-running `qmd update` subprocess
   * is killed promptly rather than left in flight after `httpServer.stop()`.
   *
   * Returns true if the sync succeeded (QMD now available), false otherwise.
   */
  async startupSearchSync(signal?: AbortSignal): Promise<boolean> {
    return this.searchSync().startupSearchSync(signal);
  }

  private searchSyncRunner: StartupSearchSyncRunner | undefined;
  private searchSync(): StartupSearchSyncRunner {
    this.searchSyncRunner ??= new StartupSearchSyncRunner({
      deps: this.deps,
      currentOrNewStartupEpoch: () => this.currentOrNewStartupEpoch(),
      isCurrentStartupEpoch: (epoch) => this.isCurrentStartupEpoch(epoch),
      linkedEpochAbortController: (epoch, signal) => this.linkedEpochAbortController(epoch, signal),
      probeForStartupEpoch: (epoch, signal) => this.probeForStartupEpoch(epoch, signal),
      startupNamespaces: (epoch) => this.startupNamespaces(epoch),
    });
    return this.searchSyncRunner;
  }
}
