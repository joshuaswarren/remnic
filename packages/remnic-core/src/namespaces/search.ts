import { resolveNamespaceCapabilities, resolveQmdCapabilities } from "../capabilities.js";
import path from "node:path";
import { realpathSync } from "node:fs";
import type { PluginConfig, QmdSearchResult } from "../types.js";
import type {
  SearchBackend,
  SearchExecutionOptions,
  SearchQueryOptions,
  SearchBackendStatus,
  OperationalSearchHealth,
} from "../search/port.js";
import { reportSearchDegradation } from "../search/port.js";
import { createSearchBackend } from "../search/factory.js";
import { namespaceIdentityToken, normalizeNamespaceIdentity } from "./identity.js";
import { ALL_CATEGORY_DIRS } from "../utils/category-dir.js";

const NESTED_NAMESPACE_FILTER_OVERFETCH_FACTOR = 4;
const NESTED_NAMESPACE_FILTER_OVERFETCH_MIN = 50;

// Short TTL so repeated health polls skip a full QMD re-probe (~1.5s).
const HEALTH_RESULT_CACHE_TTL_MS = 10_000;

// Each cross-namespace search leg gets this budget; a stalled backend leg
// degrades its own namespace instead of holding the whole search (#3139).
export const NAMESPACE_SEARCH_LEG_TIMEOUT_MS = 25_000;

export function namespaceCollectionName(
  baseCollection: string,
  namespace: string,
  options?: {
    defaultNamespace?: string;
    useLegacyDefaultCollection?: boolean;
  },
): string {
  const trimmed = normalizeNamespaceIdentity(namespace);
  const defaultNamespace = normalizeNamespaceIdentity(options?.defaultNamespace ?? "") || "default";
  if (
    options?.useLegacyDefaultCollection === true &&
    trimmed === defaultNamespace
  ) {
    return baseCollection;
  }

  return `${baseCollection}--${namespaceIdentityToken(trimmed || defaultNamespace)}`;
}

type StorageRouterLike = {
  storageFor(namespace: string): Promise<{ dir: string }>;
};

type NamespaceBackendRecord = {
  backend: SearchBackend;
  collection: string;
  memoryDir: string;
  available: boolean;
  collectionState: CollectionState;
  filtersNestedNamespaces: boolean;
  disposed: boolean;
};

export interface NamespaceUpdateResult {
  backendCount: number;
  eligibleNamespaces: string[];
}

export type CollectionState = "present" | "missing" | "unknown" | "skipped";

export interface NamespaceSearchHealth {
  collection: string;
  memoryDir: string;
  available: boolean;
  collectionState: CollectionState;
  debugStatus: string;
  installedVersion: string | null;
  supportedVersion: string | null;
  supported: boolean | null;
  upgradeAvailable: boolean | null;
  doctorAvailable: boolean | null;
  daemonMode: boolean | null;
  pendingEmbeddings: number | null;
  oldestPendingAgeMs: number | null;
  embeddingBacklogThreshold: number;
}

/** True when the pending-embedding count is above a positive backlog threshold. */
export function embeddingBacklogExceeds(pending: number | null, threshold: number): boolean {
  return threshold > 0 && pending !== null && pending > threshold;
}

/**
 * The one definition of a degraded search answer. The readiness consumer
 * reports it, and `healthForNamespace` refuses to cache it.
 */
export function isSearchHealthDegraded(
  health: Pick<NamespaceSearchHealth, "available" | "collectionState" | "pendingEmbeddings"> &
    Partial<Pick<NamespaceSearchHealth, "supported">>,
  backlogThreshold: number,
): boolean {
  const active = health.available && health.collectionState !== "missing";
  return (
    !active ||
    health.collectionState === "unknown" ||
    health.supported === false ||
    embeddingBacklogExceeds(health.pendingEmbeddings, backlogThreshold)
  );
}

type NamespaceScopedSearchConfig = PluginConfig & {
  hostEmbeddingProviderScope?: string;
};

type BackendRecordOptions = {
  autoCreateCollection: boolean;
  abortAsUnavailable: boolean;
  failOpenMissingGuardedCollection: boolean;
};

export class NamespaceSearchRouter {
  private readonly cache = new Map<string, Promise<NamespaceBackendRecord>>();
  // Scoped to the backend record's lifetime; a native result supersedes older CLI probes.
  private readonly nativeHealthRevision = new WeakMap<Promise<NamespaceBackendRecord>, number>();
  private readonly healthResultCache = new Map<
    string,
    { expiresAt: number; value: NamespaceSearchHealth }
  >();

  private readonly pendingDisposals = new Set<Promise<void>>();

  constructor(
    private readonly config: PluginConfig,
    private readonly storageRouter: StorageRouterLike,
    private readonly createBackend: (config: PluginConfig) => SearchBackend = createSearchBackend,
  ) {}

  async collectionForNamespace(namespace: string): Promise<string> {
    return (await this.backendRecordFor(namespace)).collection;
  }

  /**
   * Resolve the search backend for a namespace (#2019). Returns `unknown` so
   * callers (e.g. the prioritized-embed path) duck-type for capability like
   * `embedFiles` rather than depending on a concrete QMD shape. Reuses the
   * cached backend record, so this never re-creates a backend. Returns `null`
   * when the namespace backend is unavailable.
   */
  async backendForNamespace(namespace: string): Promise<unknown> {
    const record = await this.backendRecordFor(namespace);
    return record.available ? record.backend : null;
  }

  async searchAcrossNamespaces(options: {
    query: string;
    namespaces: string[];
    maxResults?: number;
    mode?: "search" | "hybrid" | "bm25" | "vector";
    searchOptions?: SearchQueryOptions;
    execution?: SearchExecutionOptions;
  }): Promise<QmdSearchResult[]> {
    const query = options.query.trim();
    if (!query) return [];
    const maxResults = Math.max(0, Math.floor(options.maxResults ?? this.config.qmdMaxResults));
    if (maxResults === 0) return [];

    const method = options.mode ?? "search";
    const namespaces = Array.from(new Set(options.namespaces.map(normalizeNamespaceIdentity).filter(Boolean)));
    if (namespaces.length === 0) return [];

    const resultsByNamespace = await Promise.all(
      namespaces.map(async (namespace) => {
        const record = await this.backendRecordFor(namespace);
        if (!record.available || record.collectionState === "missing") {
          // A per-namespace backend that is unavailable (or missing its
          // collection) must report like any other QMD skip (#1536): its
          // empty contribution is otherwise indistinguishable from a true
          // no-matches for that namespace (codex round-5 review on #1544).
          try {
            options.execution?.onDegradation?.({
              backend: "qmd",
              code: "backend_unavailable",
              detail:
                record.collectionState === "missing"
                  ? `namespace collection missing: ${namespace}`
                  : `namespace backend unavailable: ${namespace}`,
            });
          } catch {
            // Observers must never break search.
          }
          return { namespace, results: [] as QmdSearchResult[] };
        }
        const backendLimit = backendSearchLimit(record, maxResults);
        // One stalled backend leg must not hold the whole cross-namespace
        // search (#3139). The backend gets the deadline signal so it cancels
        // its own work, and the await is raced against the same budget. A leg
        // that outlives its budget degrades only its own namespace; real
        // backend errors and caller aborts propagate as before.
        const legAbort = new AbortController();
        const legTimer = setTimeout(() => legAbort.abort(), NAMESPACE_SEARCH_LEG_TIMEOUT_MS);
        const legSignal = options.execution?.signal
          ? AbortSignal.any([options.execution.signal, legAbort.signal])
          : legAbort.signal;
        const legExecution: SearchExecutionOptions = { ...options.execution, signal: legSignal };
        let leg: Promise<QmdSearchResult[]>;
        switch (method) {
          case "hybrid":
            leg = record.backend.hybridSearch(
              query,
              record.collection,
              backendLimit,
              legExecution,
            );
            break;
          case "bm25":
            leg = record.backend.bm25Search(
              query,
              record.collection,
              backendLimit,
              legExecution,
            );
            break;
          case "vector":
            leg = record.backend.vectorSearch(
              query,
              record.collection,
              backendLimit,
              legExecution,
            );
            break;
          default:
            leg = record.backend.search(
              query,
              record.collection,
              backendLimit,
              options.searchOptions,
              legExecution,
            );
            break;
        }
        let results: QmdSearchResult[];
        try {
          results = await awaitWithAbort(leg, legSignal);
        } catch (error) {
          if (options.execution?.signal?.aborted || !legAbort.signal.aborted) throw error;
          reportSearchDegradation(options.execution, {
            backend: "qmd",
            code: "deadline_exceeded",
            detail: `namespace search deadline exceeded: ${namespace}`,
          });
          return { namespace, results: [] };
        } finally {
          clearTimeout(legTimer);
        }
        results = filterNamespaceSubtreeResults(record, results)
          .map((result) => ({
            ...result,
            namespace,
            // Resolve to an absolute path so the (namespace, path) identity is
            // globally unique — same-relative-path hits from different namespaces
            // stay distinct across every downstream consumer with no special
            // handling. Display/citation surfaces relativize for portability (#2020).
            path: resolveNamespaceResultPath(record.memoryDir, record.collection, result.path),
          }))
          // Reject hits whose resolved path escapes the queried namespace's
          // storage root (#2077). A stale/corrupt per-namespace collection can
          // return a path owned by another namespace; stamping it would let
          // downstream scope checks (which trust the stamped namespace) and
          // absolute-path resolution surface a foreign-namespace memory.
          .filter((result) => resolvedPathIsInsideNamespaceRoot(record.memoryDir, result.path));
        return { namespace, results };
      }),
    );

    return mergeNamespaceSearchResults(resultsByNamespace, maxResults);
  }

  /**
   * Update all namespace backends.
   * Returns the number of backends for which an update was attempted
   * (i.e., available and collection present).  Callers can treat 0 as a
   * signal that no backend was eligible — useful for success-verification in
   * startup-sync when namespacesEnabled is true.
   */
  async updateNamespaces(
    namespaces: string[],
    execution?: SearchExecutionOptions,
    options?: { strict?: boolean; force?: boolean },
  ): Promise<number> {
    return (await this.updateNamespacesDetailed(namespaces, execution, options)).backendCount;
  }

  async updateNamespacesDetailed(
    namespaces: string[],
    execution?: SearchExecutionOptions,
    options?: { strict?: boolean; force?: boolean },
  ): Promise<NamespaceUpdateResult> {
    const unique = Array.from(new Set(namespaces.map(normalizeNamespaceIdentity).filter(Boolean)));
    const eligible = (await Promise.all(
      unique.map(async (namespace) => {
        const record = await this.backendRecordFor(namespace);
        return record.available && record.collectionState !== "missing"
          ? { namespace, record }
          : null;
      }),
    )).filter((entry): entry is { namespace: string; record: NamespaceBackendRecord } => entry !== null);

    const globalEntry = eligible.find(({ record }) => record.backend.updatesAllCollections?.() === true);
    const scopedEntries = globalEntry
      ? eligible.filter(({ record }) => record.backend.updatesAllCollections?.() !== true)
      : eligible;

    await Promise.all([
      globalEntry
        ? updateBackendRecord(globalEntry.record, execution, options)
        : Promise.resolve(),
      ...scopedEntries.map(({ record }) => updateBackendRecord(record, execution, options)),
    ]);

    return {
      backendCount: (globalEntry ? 1 : 0) + scopedEntries.length,
      eligibleNamespaces: eligible.map(({ namespace }) => namespace),
    };
  }

  async embedNamespaces(namespaces: string[], options?: { strict?: boolean }): Promise<void> {
    const unique = Array.from(new Set(namespaces.map(normalizeNamespaceIdentity).filter(Boolean)));
    await Promise.all(
      unique.map(async (namespace) => {
        const record = await this.backendRecordFor(namespace);
        if (!record.available || record.collectionState === "missing") return;
        await embedBackendRecord(record, options);
      }),
    );
  }

  /**
   * Re-run the collection ensure for a namespace whose cached record settled
   * `unknown` (issue #3800): the re-warm uses the cached backend instance in
   * place — no backend re-creation, no cache eviction for other namespaces —
   * and updates the cached record's `available` and `collectionState` from the
   * fresh ensure result. Namespaces with no cached record fall through to
   * `ensureNamespaceCollection`.
   */
  async rewarmNamespaceCollection(
    namespace: string,
    execution?: SearchExecutionOptions,
  ): Promise<"present" | "missing" | "unknown" | "skipped"> {
    const key = this.namespaceKey(namespace);
    const cached = await this.cache.get(key);
    if (!cached) {
      return this.ensureNamespaceCollection(namespace, execution);
    }
    if (cached.disposed) return "skipped";
    if (!cached.available) {
      // A failed startup probe lands available=false and checkCollection
      // early-returns "unknown" without ever running `collection list`, so
      // the ensure alone can never recover the record. Re-probe first; a
      // still-down backend stays unknown instead of settling permanently.
      const probed = await cached.backend.probe(execution).catch(() => false);
      if (!probed) return "unknown";
    }
    let state: CollectionState;
    try {
      state = await cached.backend.ensureCollection(
        cached.memoryDir,
        cached.collection,
        { signal: execution?.signal },
      );
    } catch {
      return "unknown";
    }
    if (state === "present" || state === "missing") {
      cached.available = state === "present";
    }
    cached.collectionState = state;
    return state;
  }

  async ensureNamespaceCollection(
    namespace: string,
    execution?: SearchExecutionOptions,
  ): Promise<"present" | "missing" | "unknown" | "skipped"> {
    const record = await this.backendRecordFor(namespace, execution);
    return record.collectionState;
  }

  async healthForNamespace(
    namespace: string,
    execution?: SearchExecutionOptions,
  ): Promise<NamespaceSearchHealth> {
    const key = this.namespaceKey(namespace);
    let pending = this.cache.get(key);
    let operational = await this.operationalHealthForNamespace(key, execution);
    if (!operational && this.cache.get(key) !== pending) {
      pending = this.cache.get(key);
      operational = await this.operationalHealthForNamespace(key, execution);
    }
    if (operational) return operational();
    const cached = this.healthResultCache.get(key);
    if (operational === undefined && this.cache.get(key) === pending &&
      cached && cached.expiresAt > Date.now() &&
      !execution?.signal?.aborted && resolveQmdCapabilities(this.config).qmd !== false) {
      return { ...cached.value };
    }

    const nativeRevision = pending && this.nativeHealthRevision.get(pending);
    const record = await this.createBackendRecordFor(
      key,
      execution,
      {
        autoCreateCollection: false,
        abortAsUnavailable: true,
        failOpenMissingGuardedCollection: false,
      },
    );
    let health: NamespaceSearchHealth;
    try {
      const liveRecord = await this.liveCachedRecordForHealth(key, record, execution);
      const diagnosticBackend = liveRecord?.backend ?? record.backend;
      const backendStatus =
        diagnosticBackend.status
          ? await Promise.race([
              diagnosticBackend.status().catch(() => null),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000).unref?.()),
            ])
          : null;
      const collectionState =
        liveRecord?.collectionState === "missing"
          ? "missing"
          : record.collectionState;

      health = this.describeHealth(
        record, diagnosticBackend,
        execution?.signal?.aborted ? "unknown" : collectionState,
        execution?.signal?.aborted ? null : backendStatus,
        liveRecord?.available ?? record.available,
      );
    } finally {
      const dispose = (record.backend as { dispose?: () => void | Promise<void> }).dispose;
      await dispose?.call(record.backend);
    }

    if (execution?.signal?.aborted || this.cache.get(key) !== pending ||
        (pending && this.nativeHealthRevision.get(pending) !== nativeRevision)) {
      return { ...health, collectionState: "unknown", pendingEmbeddings: null, oldestPendingAgeMs: null };
    }
    // Cache only a healthy, unsuperseded diagnostic.
    if (
      operational === undefined &&
      !isSearchHealthDegraded(health, health.embeddingBacklogThreshold)
    ) {
      this.healthResultCache.set(key, {
        expiresAt: Date.now() + HEALTH_RESULT_CACHE_TTL_MS,
        value: { ...health },
      });
    }
    return health;
  }

  private describeHealth(
    record: NamespaceBackendRecord,
    diagnosticBackend: SearchBackend,
    collectionState: CollectionState,
    backendStatus: SearchBackendStatus | null,
    available = record.available,
  ): NamespaceSearchHealth {
    const versionStatus = diagnosticBackend.getVersionStatus?.();
    const statusFailed = diagnosticBackend.status &&
      (backendStatus === null || "error" in backendStatus ||
        !Number.isSafeInteger(backendStatus.pendingEmbeddings) ||
        backendStatus.pendingEmbeddings === null || backendStatus.pendingEmbeddings < 0);
    return {
      collection: record.collection,
      memoryDir: record.memoryDir,
      available,
      collectionState: collectionState !== "missing" && (statusFailed || versionStatus?.supported === false)
        ? "unknown" : collectionState,
      debugStatus: diagnosticBackend.debugStatus(),
      installedVersion: versionStatus?.installedVersion ?? null,
      supportedVersion: versionStatus?.supportedVersion ?? null,
      supported: versionStatus?.supported ?? null,
      upgradeAvailable: versionStatus?.upgradeAvailable ?? null,
      doctorAvailable: versionStatus?.capabilities?.doctor ?? null,
      daemonMode: daemonModeForBackend(diagnosticBackend),
      pendingEmbeddings: backendStatus?.pendingEmbeddings ?? null,
      oldestPendingAgeMs: backendStatus?.oldestPendingAgeMs ?? null,
      embeddingBacklogThreshold: this.config.qmdEmbeddingBacklogThreshold,
    };
  }

  private async operationalHealthForNamespace(
    key: string,
    execution?: SearchExecutionOptions,
  ): Promise<(() => NamespaceSearchHealth) | null | undefined> {
    const pending = this.cache.get(key);
    if (!pending) return undefined;
    if (execution?.signal?.aborted || resolveQmdCapabilities(this.config).qmd === false) return null;
    const record = await awaitWithAbort(pending, execution?.signal).catch(() => null);
    if (!record) return null;
    const backend = record.backend;
    const daemonMode = daemonModeForBackend(backend);
    const operationalIdentity = backend.operationalHealthIdentity?.();
    const ownsRecord = () => !execution?.signal?.aborted && this.cache.get(key) === pending &&
      !record.disposed && resolveQmdCapabilities(this.config).qmd !== false && record.backend === backend;
    const current = () => ownsRecord() && record.available && backend.isAvailable() &&
      daemonModeForBackend(backend) === daemonMode &&
      backend.operationalHealthIdentity?.() === operationalIdentity;
    const refused = () => this.describeHealth(
      record, backend, record.collectionState === "missing" ? "missing" : "unknown", null,
      record.available && !record.disposed,
    );
    // A failed initial probe never established an operational connection.
    if (!record.available && record.collectionState === "unknown" && ownsRecord()) return undefined;
    if (!current()) return refused;
    if (!backend.readOperationalHealth) return undefined;
    if (record.collectionState === "missing") return refused;
    const storage = await awaitWithAbort(this.storageRouter.storageFor(key), execution?.signal).catch(() => null);
    if (!current() || !storage) return refused;
    const expectedCollection = () => namespaceCollectionName(this.config.qmdCollection, key, {
      defaultNamespace: this.config.defaultNamespace,
      useLegacyDefaultCollection: key === this.namespaceKey("") && storage.dir === this.config.memoryDir,
    });
    if (record.memoryDir !== storage.dir || record.collection !== expectedCollection()) return refused;

    let snapshot: OperationalSearchHealth | null | undefined;
    try {
      snapshot = await awaitWithAbort(
        backend.readOperationalHealth(storage.dir, execution), execution?.signal,
      );
    } catch {
      return refused;
    }
    if (snapshot === null) return refused;
    const currentStorage = await awaitWithAbort(
      this.storageRouter.storageFor(key), execution?.signal,
    ).catch(() => null);
    const canPublish = () => current() && currentStorage?.dir === storage.dir &&
      record.memoryDir === storage.dir && record.collection === expectedCollection() &&
      snapshot?.isCurrent?.() !== false;
    if (!canPublish()) return refused;
    if (snapshot === undefined) return undefined;
    // The public caller resumes after this helper; invalidation can run in between.
    return () => {
      if (!canPublish()) return refused();
      const health = this.describeHealth(record, backend, snapshot.collectionState, snapshot);
      this.healthResultCache.delete(key);
      this.nativeHealthRevision.set(pending, (this.nativeHealthRevision.get(pending) ?? 0) + 1);
      return health;
    };
  }

  private async liveCachedRecordForHealth(
    key: string,
    disposableRecord: NamespaceBackendRecord,
    execution?: SearchExecutionOptions,
  ): Promise<NamespaceBackendRecord | null> {
    const pending = this.cache.get(key);
    if (!pending) return null;
    const cachedRecord = await awaitWithAbort(pending, execution?.signal).catch(() => null);
    if (!cachedRecord) return null;
    if (!cachedRecord.available && cachedRecord.collectionState === "unknown" && !cachedRecord.disposed) return null;
    if (cachedRecord.collection !== disposableRecord.collection) return null;
    if (cachedRecord.memoryDir !== disposableRecord.memoryDir) return null;
    return cachedRecord;
  }

  private trackDisposal(promise: Promise<void>): void {
    this.pendingDisposals.add(promise);
    void promise.finally(() => this.pendingDisposals.delete(promise));
  }

  private async drainPendingDisposals(): Promise<void> {
    if (this.pendingDisposals.size === 0) return;
    await Promise.allSettled(this.pendingDisposals);
  }

  /** Clear cached backend records so the next access re-probes availability. */
  clearCache(): void {
    this.healthResultCache.clear();
    const pendingRecords = Array.from(this.cache.values());
    this.cache.clear();
    const disposal = Promise.allSettled(pendingRecords).then(async (settled) => {
      await Promise.allSettled(
        settled.flatMap((entry) =>
          entry.status === "fulfilled" ? [this.disposeRecord(entry.value)] : []),
      );
    });
    this.trackDisposal(disposal);
  }

  private async disposeRecord(record: NamespaceBackendRecord): Promise<void> {
    if (record.disposed) return;
    record.disposed = true;
    const dispose = (record.backend as { dispose?: () => void | Promise<void> }).dispose;
    await dispose?.call(record.backend);
  }

  /** Release any per-namespace backend handles held by cached records. */
  async dispose(): Promise<void> {
    await this.drainPendingDisposals();
    this.healthResultCache.clear();
    const pendingRecords = Array.from(this.cache.values());
    this.cache.clear();
    const settled = await Promise.allSettled(pendingRecords);
    await Promise.allSettled(
      settled.flatMap((entry) =>
        entry.status === "fulfilled" ? [this.disposeRecord(entry.value)] : []),
    );
  }

  /**
   * Disable namespace search for this runtime while retaining the resolved
   * records as unavailable/missing. This releases concrete QMD/daemon handles
   * without letting later reads recreate a search backend after the root path
   * has been switched to NoopSearchBackend for a missing collection.
   */
  async disableSearchBackends(): Promise<void> {
    this.healthResultCache.clear();
    const settled = await Promise.allSettled(this.cache.values());
    await Promise.allSettled(
      settled.flatMap((entry) => {
        if (entry.status !== "fulfilled") return [];
        entry.value.available = false;
        entry.value.collectionState = "missing";
        return [this.disposeRecord(entry.value)];
      }),
    );
  }

  private namespaceKey(namespace: string): string {
    return normalizeNamespaceIdentity(namespace) || normalizeNamespaceIdentity(this.config.defaultNamespace);
  }

  private async backendRecordFor(
    namespace: string,
    execution?: SearchExecutionOptions,
  ): Promise<NamespaceBackendRecord> {
    await this.drainPendingDisposals();
    const key = this.namespaceKey(namespace);
    const existing = this.cache.get(key);
    if (existing) return await existing;

    const pending = this.createBackendRecordFor(key, execution, {
      autoCreateCollection: true,
      abortAsUnavailable: false,
      failOpenMissingGuardedCollection: true,
    }).catch((error) => {
      this.cache.delete(key);
      throw error;
    });

    this.cache.set(key, pending);
    return await pending;
  }

  private async createBackendRecordFor(
    key: string,
    execution: SearchExecutionOptions | undefined,
    options: BackendRecordOptions,
  ): Promise<NamespaceBackendRecord> {
    const storage = await this.storageRouter.storageFor(key);
    const useLegacyDefaultCollection =
      key === this.namespaceKey("") && storage.dir === this.config.memoryDir;
    const filtersNestedNamespaces =
      resolveNamespaceCapabilities(this.config).namespaces === true && useLegacyDefaultCollection;
    const rootHostEmbeddingScope =
      (this.config as NamespaceScopedSearchConfig).hostEmbeddingProviderScope ??
      this.config.memoryDir;
    const scopedConfig: NamespaceScopedSearchConfig = {
      ...this.config,
      memoryDir: storage.dir,
      hostEmbeddingProviderScope: rootHostEmbeddingScope,
      qmdCollection: namespaceCollectionName(this.config.qmdCollection, key, {
        defaultNamespace: this.config.defaultNamespace,
        useLegacyDefaultCollection,
      }),
    };

    const backend = this.createBackend(scopedConfig);
    try {
      const availabilityProbe =
        options.autoCreateCollection || typeof backend.checkAvailability !== "function"
          ? backend.probe(execution)
          : backend.checkAvailability({ signal: execution?.signal });
      const available = await awaitWithAbort(availabilityProbe, execution?.signal).catch((error) => {
        if (error instanceof NamespaceSearchAbortError && !options.abortAsUnavailable) {
          throw error;
        }
        return false;
      });
      const collectionState = available
        ? await awaitWithAbort(
          // The legacy default namespace at the flat root (`filtersNestedNamespaces`)
          // shares its `memoryDir` with the `namespaces/` container, so its base
          // collection is a "broad root" that also indexes nested-namespace files.
          // We STILL auto-create it (issue #1929): the search side already targets
          // this exact base collection and `filterNamespaceSubtreeResults` strips
          // the nested `namespaces/` subtree out of its results, so index and
          // search stay symmetric. Skipping creation left a configured default
          // namespace (e.g. `geek`) with maintenance "ran" but no collection and 0
          // recall results. `ensureCollection` is a no-op when the collection is
          // already present, so legacy installs that pre-created the broad root are
          // unaffected.
          this.collectionStateForBackend(backend, storage.dir, scopedConfig.qmdCollection, {
            autoCreate: options.autoCreateCollection,
            failOpenMissingGuardedCollection: options.failOpenMissingGuardedCollection,
            execution,
          }),
          execution?.signal,
        ).catch((error) => {
          if (error instanceof NamespaceSearchAbortError && !options.abortAsUnavailable) {
            throw error;
          }
          return "unknown" as const;
        })
        : "unknown";
      return {
        backend,
        collection: scopedConfig.qmdCollection,
        memoryDir: storage.dir,
        available,
        collectionState,
        filtersNestedNamespaces,
        disposed: false,
      };
    } catch (error) {
      const dispose = (backend as { dispose?: () => void | Promise<void> }).dispose;
      if (dispose) {
        await Promise.resolve(dispose.call(backend)).catch(() => {});
      }
      throw error;
    }
  }

  private async collectionStateForBackend(
    backend: SearchBackend,
    memoryDir: string,
    collection: string,
    options: {
      autoCreate: boolean;
      failOpenMissingGuardedCollection: boolean;
      execution?: SearchExecutionOptions;
    },
  ): Promise<CollectionState> {
    if (!options.autoCreate) {
      if (!backend.checkCollection) return "unknown";
      const collectionState = await backend
        .checkCollection(collection, options.execution)
        .catch(() => "unknown" as const);
      return options.failOpenMissingGuardedCollection && collectionState === "missing"
        ? "unknown"
        : collectionState;
    }
    return await backend.ensureCollection(memoryDir, collection, options.execution).catch(() => "unknown" as const);
  }
}

class NamespaceSearchAbortError extends Error {
  constructor() {
    super("operation aborted");
  }
}

function awaitWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) {
    // The operation was started with this same aborted signal and will reject
    // on its own. Without a handler that second rejection is unhandled and
    // ends the process.
    operation.catch(() => {});
    return Promise.reject(new NamespaceSearchAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new NamespaceSearchAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

function filterNamespaceSubtreeResults(
  record: NamespaceBackendRecord,
  results: QmdSearchResult[],
): QmdSearchResult[] {
  if (!record.filtersNestedNamespaces) return results;
  return results.filter((result) =>
    !pathIsInsideNamespaceSubtree(record.memoryDir, record.collection, result.path)
  );
}

function backendSearchLimit(
  record: NamespaceBackendRecord,
  maxResults: number,
): number {
  if (!record.filtersNestedNamespaces) return maxResults;
  return Math.max(
    maxResults,
    maxResults * NESTED_NAMESPACE_FILTER_OVERFETCH_FACTOR,
    NESTED_NAMESPACE_FILTER_OVERFETCH_MIN,
  );
}

async function updateBackendRecord(
  record: NamespaceBackendRecord,
  execution?: SearchExecutionOptions,
  options?: { strict?: boolean; force?: boolean },
): Promise<void> {
  if (options?.strict === true) {
    if (
      // Forced refreshes must skip the throttled all-collections update: its
      // success has to prove the current writes are indexed, which a throttle
      // skip cannot.
      options.force !== true &&
      record.backend.updatesAllCollections?.() === true &&
      typeof record.backend.updateStrict === "function"
    ) {
      await record.backend.updateStrict(execution);
      return;
    }
    if (typeof record.backend.updateCollectionStrict === "function") {
      await record.backend.updateCollectionStrict(record.collection, execution);
      return;
    }
    // Backends with no strict variant (Orama, LanceDB, Meilisearch, remote) have a fail-open
    // update(): it resolves when it returned early or failed. Their updateCompleted() says
    // whether the refresh ran, so strict callers get a failure instead of a fake success.
    const completed = await record.backend.updateCompleted?.(execution);
    if (completed !== undefined) {
      if (!completed) throw new Error("search backend update did not complete");
      return;
    }
  }
  await record.backend.update(execution);
}

async function embedBackendRecord(
  record: NamespaceBackendRecord,
  options?: { strict?: boolean },
): Promise<void> {
  if (options?.strict === true) {
    if (typeof record.backend.embedCollectionStrict === "function") {
      await record.backend.embedCollectionStrict(record.collection);
      return;
    }
    if (typeof record.backend.embedStrict === "function") {
      await record.backend.embedStrict();
      return;
    }
  }
  if (typeof record.backend.embedCollection === "function") {
    await record.backend.embedCollection(record.collection);
    return;
  }
  await record.backend.embed();
}

function daemonModeForBackend(backend: SearchBackend): boolean | null {
  return "isDaemonMode" in backend && typeof backend.isDaemonMode === "function"
    ? backend.isDaemonMode() === true
    : null;
}

function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function pathIsInsideNamespaceSubtree(
  memoryDir: string,
  collection: string,
  resultPath: string | undefined,
): boolean {
  if (!resultPath) return false;
  const normalizedResultPath = normalizeQmdResultPath(resultPath, collection);
  const memoryRoot = path.resolve(memoryDir);
  const namespacesRoot = path.join(memoryRoot, "namespaces");
  const candidate = path.isAbsolute(normalizedResultPath)
    ? path.normalize(normalizedResultPath)
    : path.resolve(memoryRoot, normalizedResultPath);
  return isContainedPath(namespacesRoot, candidate);
}

/**
 * Reject a QMD hit whose resolved path escapes the queried namespace's storage
 * root (#2077). `resolvedPath` is the already-resolved value produced by
 * `resolveNamespaceResultPath`; a stale/corrupt per-namespace collection can
 * yield an absolute path owned by another namespace, and stamping it with the
 * queried namespace would surface a foreign-namespace memory downstream.
 *
 * Lexical containment runs first — it is cheap and the only check possible when
 * the file is not yet on disk (a stale collection may cite a since-deleted
 * path). When both root and candidate exist, their filesystem realpaths are
 * canonicalized and re-checked so a symlink planted inside the namespace root
 * cannot resolve into another namespace or outside storage. An unresolved path
 * (ENOENT) keeps the lexical result rather than rejecting the stale-collection
 * case this guard targets.
 */
function resolvedPathIsInsideNamespaceRoot(memoryDir: string, resolvedPath: string): boolean {
  const root = path.resolve(memoryDir);
  const candidate = path.isAbsolute(resolvedPath)
    ? path.normalize(resolvedPath)
    : path.resolve(root, resolvedPath);
  if (!isContainedPath(root, candidate)) return false;
  try {
    return isContainedPath(realpathSync.native(root), realpathSync.native(candidate));
  } catch {
    return true;
  }
}
export function normalizeQmdResultPath(resultPath: string, collection: string): string {
  let value = resultPath.trim();
  if (value.startsWith("qmd://")) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "qmd:" && parsed.hostname === collection) {
        value = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
      }
    } catch {
      const remainder = value.slice("qmd://".length);
      const slashIndex = remainder.indexOf("/");
      if (slashIndex !== -1) {
        value = remainder.slice(slashIndex + 1);
      }
    }
  }

  // Only strip a genuine QMD collection prefix — never when the collection name
  // collides with a memory category dir (e.g. qmdCollection == "facts"), or a
  // bare "facts/<id>.md" hit would be corrupted to "<id>.md" and fail namespace
  // reads/access tracking (#2020).
  const collectionPrefix = `${collection}/`;
  if (value.startsWith(collectionPrefix) && !ALL_CATEGORY_DIRS.includes(collection)) {
    value = value.slice(collectionPrefix.length);
  }
  return value;
}
export function resolveNamespaceResultPath(
  memoryDir: string,
  collection: string,
  resultPath: string,
): string {
  const normalized = normalizeQmdResultPath(resultPath, collection);
  if (path.isAbsolute(normalized)) return normalized;
  const root = path.resolve(memoryDir);
  const resolved = path.resolve(root, normalized);
  const relative = path.relative(root, resolved);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return resultPath;
  }
  return resolved;
}
function mergeNamespaceSearchResults(
  lists: Array<{ namespace: string; results: QmdSearchResult[] }>,
  maxResults: number,
): QmdSearchResult[] {
  const merged = new Map<string, QmdSearchResult>();

  for (const { namespace, results } of lists) {
    for (const result of results) {
      const key = `${namespace}\0${result.path || result.docid}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...result, namespace });
        continue;
      }
      if (result.score > existing.score) {
        merged.set(key, {
          ...result,
          namespace,
          snippet: existing.snippet || result.snippet || "",
        });
      }
    }
  }

  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);
}
