import { z } from "zod";
import { canReadNamespace, defaultNamespaceForPrincipal } from "./namespaces/principal.js";
import type { ResolvedScopeProfilePlan } from "./namespaces/scope-profiles.js";
import { EngramAccessInputError } from "./access-errors.js";
import { isNamespaceAllowed, tokenCapabilityStore } from "./access-token-capabilities.js";
import type { NamespaceCatalog } from "./namespaces/catalog.js";
import { log } from "./logger.js";
import type { SearchDegradation, SearchExecutionOptions } from "./search/port.js";
import { parseRewindTimestamp } from "./temporal-validity.js";
import type { PluginConfig } from "./types.js";

/**
 * Issue #2018: `memory_search` has no sessionKey, so — unlike recall — it
 * cannot resolve a coding overlay. With scope profiles active and no overlay,
 * `expandScopeProfileReadNamespaces` derives a per-principal self namespace.
 * On a legacy flat-root deployment the corpus still lives under the configured
 * DEFAULT namespace's base collection, which that derived set excludes, so
 * every query silently returned 0.
 *
 * Returns the configured default namespace to merge into the profile read set
 * when the base collection must stay reachable, or `null` otherwise. ALL of:
 *
 *   - the default namespace is THIS principal's own self store — i.e. the
 *     principal has no dedicated namespace policy, so
 *     `defaultNamespaceForPrincipal` resolves to the configured default. On a
 *     multi-tenant scope-profile deployment every principal has its own
 *     policy; reaching into the default would read ANOTHER namespace, so the
 *     fallback must not fire (#2056 r2 / #1501 privateOnly);
 *   - the profile resolved `userGlobal` as a READABLE layer (not just listed
 *     it in `readOrder`). `serverShared` maps to `sharedNamespace`, not the
 *     default, and an unreadable resolved layer is a deliberate omission —
 *     neither may trigger this fallback (#2056 r2);
 *   - the profile's resolved self namespace is NOT already the default
 *     (otherwise it is already in the set);
 *   - the principal is authorized to read the default namespace.
 *
 * The flat-root signal is resolved lazily via {@link defaultAtFlatRootProvider}
 * — the provider is only invoked once the cheap gates (readOrder consent,
 * resolved-layer readability, principal-self, self-resolved-away, ACL) all
 * pass, so a project-only / serverShared-only / unreadable-userGlobal
 * profile never touches the default store (#2056 r6).
 */
export async function resolveMemorySearchDefaultFallback(options: {
  profilePlan: ResolvedScopeProfilePlan;
  config: PluginConfig;
  principal: string | undefined;
  /**
   * True only when the configured default namespace's storage root equals
   * `config.memoryDir` (the legacy flat-root layout). Invoked ONLY after the
   * cheap gates pass, so ineligible profiles never probe the default store.
   */
  defaultAtFlatRootProvider: () => Promise<boolean>;
}): Promise<string | null> {
  const { profilePlan, config, principal } = options;
  // Defense-in-depth: principalSelfIsDefault is only ever true alongside a
  // flat-root default on legacy deployments (a hosted scope-profile principal
  // with its own policy fails this even when default is at the flat root). It
  // is NOT redundant — it keeps a policy-having principal isolated from the
  // flat default corpus.
  const principalSelfIsDefault =
    defaultNamespaceForPrincipal(principal, config) === config.defaultNamespace;
  // readOrder must explicitly intend userGlobal (resolveScopeProfilePlan
  // always materializes a userGlobal layer even when readOrder omits it, so
  // the layer's presence alone is not consent), AND that layer must have
  // resolved readable (a listed-but-unreadable layer is a deliberate
  // omission). serverShared maps to sharedNamespace, not the default.
  const profileIntendsUserGlobal =
    profilePlan.profile.readOrder.includes("userGlobal");
  const userGlobalLayerReadable = profilePlan.layers.some(
    (layer) => layer.id === "userGlobal" && layer.readable && Boolean(layer.namespace),
  );
  const selfResolvedAwayFromDefault =
    profilePlan.baseNamespace !== config.defaultNamespace;
  if (
    !(
      profileIntendsUserGlobal &&
      userGlobalLayerReadable &&
      principalSelfIsDefault &&
      selfResolvedAwayFromDefault &&
      canReadNamespace(principal, config.defaultNamespace, config)
    )
  ) {
    // Cheap gates failed — never probe the default store.
    return null;
  }
  const defaultAtFlatRoot = await options.defaultAtFlatRootProvider();
  return defaultAtFlatRoot ? config.defaultNamespace : null;
}

/**
 * Issue #2018 r4: the explicit legacy-flat-root signal — the configured
 * default namespace's storage root equals `config.memoryDir`. Resolved from
 * storage (not inferred from config/policy shape) so a hosted scope-profile
 * deployment never reaches into the default corpus.
 */
export async function defaultNamespaceAtFlatRoot(
  getStorage: (namespace: string) => Promise<{ dir: string }>,
  config: { defaultNamespace: string; memoryDir: string },
): Promise<boolean> {
  const storage = await getStorage(config.defaultNamespace);
  return storage.dir === config.memoryDir;
}

/**
 * Merge the {@link resolveMemorySearchDefaultFallback} result into a profile
 * read-namespace set without duplicates. Returns the original set unchanged
 * when no fallback applies.
 */
export function mergeMemorySearchDefaultFallback(
  profileNamespaces: string[],
  fallback: string | null,
): string[] {
  if (!fallback || profileNamespaces.includes(fallback)) return profileNamespaces;
  return [...profileNamespaces, fallback];
}


/**
 * Run a memory_search namespace fanout with the observability required by
 * issue #2018: a silent empty fanout is surfaced as a warning (never silently
 * empty), and per-namespace backend degradations — which memory_search
 * previously swallowed — are collected and warned so a missing collection
 * looks different from a genuine no-matches.
 *
 * `search` is injected so this stays free of the orchestrator type.
 */
export async function runMemorySearchFanout<TResult>(options: {
  query: string;
  namespaces: string[];
  maxResults?: number;
  principal?: string;
  requestedNamespace?: string;
  collection?: string;
  mode?: "search" | "hybrid" | "bm25" | "vector";
  search(params: {
    query: string;
    namespaces: string[];
    maxResults?: number;
    mode: "search" | "hybrid" | "bm25" | "vector";
    execution: SearchExecutionOptions;
  }): Promise<TResult[]>;
}): Promise<TResult[]> {
  const { query, namespaces, maxResults, principal, requestedNamespace, collection } = options;
  if (namespaces.length === 0) {
    log.warn("memory_search resolved zero readable namespaces", {
      principal: principal ?? null,
      requestedNamespace: requestedNamespace ?? null,
      collection: collection ?? null,
    });
    return [];
  }
  log.debug("memory_search fanout", {
    principal: principal ?? null,
    namespaces,
    collection: collection ?? null,
  });
  const degradations: SearchDegradation[] = [];
  const results = await options.search({
    query,
    namespaces,
    maxResults,
    mode: options.mode ?? "search",
    execution: {
      onDegradation: (degradation) => degradations.push(degradation),
    },
  });
  if (degradations.length > 0) {
    log.warn("memory_search backend degradation", {
      principal: principal ?? null,
      degradations,
    });
  }
  return results;
}

/**
 * Resolve results for a FLAT corpus (namespaces disabled).
 *
 * An explicit ranking mode routes through the namespace-aware search even
 * here, because that is the only path honoring it; the legacy direct-QMD calls
 * stay the default so nothing else moves.
 */
/**
 * Reject an option combination a flat corpus cannot honor.
 *
 * A `mode` routes through the namespace-aware backend, which cannot target a
 * specific collection, so pairing the two would silently search the default
 * collection and return unrelated results (AGENTS.md pattern 39).
 *
 * Exported as its own step because callers validate BEFORE any budget
 * short-circuit: changing only the requested result count must never make an
 * invalid request succeed.
 */
export const allReadableMemorySearchArgs = z.object({
  scope: z.literal("all"),
  namespace: z.null().optional(),
  collection: z.null().optional(),
  mode: z.literal("search").nullable().optional(),
});

export async function resolveAllSearchNamespaces(
  config: PluginConfig,
  catalog: Pick<NamespaceCatalog, "enabled" | "listNamespaces">,
  principal: string,
  configured: string[],
): Promise<{ namespaces: string[]; inventoryComplete: boolean }> {
  let inventoryComplete = catalog.enabled;
  const discovered = catalog.enabled ? await catalog.listNamespaces(undefined, {
    onIncomplete: () => { inventoryComplete = false; },
  }) : [];
  const candidates = new Set([...configured, ...discovered.map(({ namespace }) => namespace)]);
  const caps = tokenCapabilityStore.getStore();
  const namespaces = [...candidates].filter((namespace) => canReadNamespace(principal, namespace, config)
    && isNamespaceAllowed(caps, namespace, config.defaultNamespace));
  return { namespaces, inventoryComplete };
}

export const MEMORY_SEARCH_MODES = ["search", "hybrid", "bm25", "vector"] as const;

export type MemorySearchMode = (typeof MEMORY_SEARCH_MODES)[number];

/**
 * Reject an unrecognized ranking mode at the service boundary.
 *
 * The HTTP and MCP schemas already validate their own input, but an
 * in-process caller reaches this service untyped. Both namespace backends
 * route an unknown mode through their DEFAULT ordinary-search branch, so a
 * typo would silently rank differently instead of reporting bad input
 * (AGENTS.md §39).
 */
/**
 * Reject a budget that is not a finite non-negative integer.
 *
 * The HTTP and MCP schemas validate their own input, but an in-process caller
 * reaches this service untyped: a negative would hit the `budget <= 0`
 * short-circuit and return a successful EMPTY page, and a fraction or a
 * non-finite value would flow into the backend limit and top-up arithmetic.
 * Zero keeps its documented meaning — an empty result with no backend call.
 */
export function assertMemorySearchLimit(maxResults: unknown): void {
  if (maxResults === undefined) return;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 0) {
    throw new EngramAccessInputError(
      `maxResults must be a non-negative integer (got ${JSON.stringify(maxResults)})`,
    );
  }
}

export function assertMemorySearchMode(mode: unknown): void {
  if (mode === undefined) return;
  if (typeof mode !== "string" || !(MEMORY_SEARCH_MODES as readonly string[]).includes(mode)) {
    throw new EngramAccessInputError(
      `mode must be one of ${MEMORY_SEARCH_MODES.join(", ")} (got ${JSON.stringify(mode)})`,
    );
  }
}

export function assertFlatCorpusOptions(
  mode: string | undefined,
  collection: string | undefined,
): void {
  assertMemorySearchMode(mode);
  if (mode && collection) {
    throw new EngramAccessInputError(
      `mode is not supported together with collection on a flat corpus (got collection: ${collection})`,
    );
  }
}

export async function runFlatCorpusMemorySearch<TResult>(options: {
  query: string;
  maxResults?: number;
  collection?: string;
  mode?: "search" | "hybrid" | "bm25" | "vector";
  searchAcrossNamespaces(params: {
    query: string;
    maxResults?: number;
    mode: "search" | "hybrid" | "bm25" | "vector";
  }): Promise<TResult[]>;
  searchGlobal(query: string, maxResults?: number): Promise<TResult[]>;
  search(query: string, collection: string | undefined, maxResults?: number): Promise<TResult[]>;
}): Promise<TResult[]> {
  const { query, maxResults, collection, mode } = options;
  assertFlatCorpusOptions(options.mode, options.collection);
  if (mode) {
    // The mode-aware backend has no collection selector on a flat corpus, so
    // honoring the mode would silently search the default collection instead
    return options.searchAcrossNamespaces({ query, maxResults, mode });
  }
  return collection === "global"
    ? options.searchGlobal(query, maxResults)
    : options.search(query, collection, maxResults);
}

/**
 * How far one generic memory search may page before it stops.
 *
 * A backend-safety bound, NOT a stand-in for corpus exhaustion — which is why
 * it is ABSOLUTE rather than a multiple of the caller's budget. Scaling it to
 * the budget made "the excluded paths happen to rank first" indistinguishable
 * from "there is nothing else": a 1,000-row request whose first 4,000 hits are
 * artifacts stopped at 4,000 and returned an empty page while valid memories
 * sat at rank 4,001. Pages that come back FULL mean the corpus is not
 * exhausted, so the loop keeps going until a short page proves it is or this
 * cap protects the backend.
 */
const MEMORY_SEARCH_CANDIDATE_CAP = 25_000;


/**
 * Run a ranked memory search and apply the generic-recall path exclusions
 * BEFORE the user-facing cap.
 *
 * Artifact isolation is a retrieval contract, not a ranking preference:
 * artifacts flow only through the dedicated verbatim path. Filtering after the
 * backend's own cap would let a handful of top-ranked artifacts shrink - or
 * empty - a page that has valid memories right behind them, so the search runs
 * with candidate headroom and tops up until the post-filter budget is met or
 * the corpus is exhausted.
 */
export async function searchWithGenericExclusion<TResult extends { path: string }>(options: {
  budget: number;
  /**
   * `false` omits `maxResults` on the FIRST request, so a caller that named no
   * budget keeps the backend's own page size on the wire; the resolved budget
   * is still what the filtered page is measured against.
   */
  sendInitialLimit: boolean;
  search(limit: number | undefined): Promise<TResult[]>;
  filterPrivate(results: TResult[]): Promise<TResult[]>;
  isExcluded(memoryPath: string): boolean;
  /**
   * Optional async per-hit eligibility gate (e.g. the `as_of_ts` rewind).
   * Runs inside the replenishment loop so ineligible hits release budget for
   * eligible hits ranked behind them — never cap before this filter.
   */
  isEligible?(hit: TResult): Promise<boolean>;
}): Promise<TResult[]> {
  const { budget } = options;
  if (budget <= 0) return [];
  let results: TResult[] = [];
  let limit: number | undefined = options.sendInitialLimit ? budget : undefined;
  // With no explicit limit the caller asked for the BACKEND's page, so that
  // page's size is the target — not the configured cap. Using the cap would
  // reissue the query whenever the backend's default page is smaller, and
  // return more rows than the same request used to.
  let target = budget;
  let firstPage = true;
  for (;;) {
    const raw = await options.search(limit);
    let eligible = raw.filter((hit) => !options.isExcluded(hit.path));
    if (options.isEligible) {
      const keep = await Promise.all(eligible.map((hit) => options.isEligible!(hit)));
      eligible = eligible.filter((_, i) => keep[i]);
    }
    results = await options.filterPrivate(eligible);
    if (firstPage) {
      firstPage = false;
      if (!options.sendInitialLimit) target = Math.min(budget, raw.length);
      if (target <= 0) return [];
    }
    if (results.length >= target) break;
    // What the backend actually served this round: its own page size when we
    // named no limit.
    const served = limit ?? raw.length;
    // A short page means the corpus is exhausted - asking for more is wasted
    // work that returns the same rows.
    if (raw.length === 0 || raw.length < served) break;
    // The cap protects the backend from an unbounded walk, but it can never
    // sit at or below what the caller explicitly asked for: a request for N
    // rows needs room BEYOND N to replace the excluded hits among them, or a
    // large search returns a short page for a count the operation deliberately
    // supports.
    const cap = Math.max(MEMORY_SEARCH_CANDIDATE_CAP, target * 2);
    if (served >= cap) break;
    limit = Math.min(served * 2, cap);
  }
  return results.slice(0, target);
}

/**
 * The whole ranked memory-search path behind `POST /engram/v1/memories/search`
 * and the `memory_search` tool: pick the flat-corpus or namespace-aware
 * backend, then apply generic-recall exclusions before the caller's cap.
 */
export interface MemorySearchResult {
  path: string;
  score: number;
  snippet: string;
  namespace?: string;
}

type MemorySearchHit = Omit<MemorySearchResult, "snippet"> & { snippet?: string };

export async function runScopedMemorySearch(options: {
  query: string;
  budget: number;
  /** `false` when the caller named no `maxResults`; see the helper below. */
  sendInitialLimit: boolean;
  /**
   * Authorize the scope. Runs BEFORE any budget decision so a zero budget - a
   * valid empty search - can never skip the namespace/principal gate and turn
   * an access error into a successful empty result.
   */
  authorizeScope(): Promise<void> | void;
  collection?: string;
  mode?: "search" | "hybrid" | "bm25" | "vector";
  namespacesEnabled: boolean;
  isExcluded(memoryPath: string): boolean;
  filterPrivate(
    results: MemorySearchHit[],
  ): Promise<MemorySearchHit[]>;
  /** `as_of_ts` rewind gate applied per hit inside the replenishment loop. */
  isEligible?(hit: MemorySearchHit): Promise<boolean>;
  flatCorpus(
    limit: number | undefined,
  ): Promise<MemorySearchHit[]>;
  namespaced(
    limit: number | undefined,
  ): Promise<MemorySearchHit[]>;
}): Promise<MemorySearchResult[]> {
  await options.authorizeScope();
  const results = await searchWithGenericExclusion({
    budget: options.budget,
    sendInitialLimit: options.sendInitialLimit,
    isExcluded: options.isExcluded,
    filterPrivate: options.filterPrivate,
    isEligible: options.isEligible,
    search: (limit) =>
      options.namespacesEnabled ? options.namespaced(limit) : options.flatCorpus(limit),
  });
  return results.map((hit) => {
    const result: MemorySearchResult = {
      path: hit.path,
      score: hit.score,
      snippet: (hit.snippet ?? "").slice(0, 800),
    };
    if (options.namespacesEnabled && hit.namespace) result.namespace = hit.namespace;
    return result;
  });
}

/** Everything the ranked memory-search surface needs from the service. */
export interface ScopedMemorySearchDeps {
  namespacesEnabled: boolean;
  defaultBudget: number;
  memoryCollections: readonly string[];
  isExcluded(memoryPath: string): boolean;
  filterPrivate(
    results: MemorySearchHit[],
    namespaces: readonly string[],
    preserveUnresolved?: boolean,
    visibilityCache?: Map<string, boolean>,
  ): Promise<MemorySearchHit[]>;
  /** Flat-corpus authorization; throws when the namespace is unreadable. */
  authorizeFlatCorpus(namespace: string | undefined, principal: string | undefined): void;
  authorizeAllNamespaces?(principal: string): Promise<{ namespaces: string[]; inventoryComplete: boolean }>;
  /** Namespace-aware authorization; throws, else returns the search fan-out. */
  authorizeNamespaces(
    namespace: string | undefined,
    principal: string | undefined,
    collection: string | undefined,
  ): Promise<string[]>;
  /** `as_of_ts` post-filter: true when the memory at `path` (in `namespace`,
   * or the default store) was created at-or-before `anchorMs`. Drop — not
   * admit — on unreadable/undated memories; fail-closed for replay evals. */
  memoryCreatedOnOrBefore?(
    memoryPath: string,
    namespace: string | undefined,
    anchorMs: number,
  ): Promise<boolean>;
  searchAcrossNamespaces(params: {
    query: string;
    namespaces?: string[];
    maxResults?: number;
    mode?: "search" | "hybrid" | "bm25" | "vector";
  }): Promise<MemorySearchHit[]>;
  searchGlobal(
    query: string,
    maxResults?: number,
  ): Promise<MemorySearchHit[]>;
  search(
    query: string,
    collection?: string,
    maxResults?: number,
  ): Promise<MemorySearchHit[]>;
}

/** The whole `memory_search` surface: validate, authorize, search, shape. */
export async function memorySearchThroughScope(
  deps: ScopedMemorySearchDeps,
  request: {
    query: string;
    scope?: "all";
    namespace?: string;
    maxResults?: number;
    collection?: string;
    mode?: "search" | "hybrid" | "bm25" | "vector";
    asOfTs?: string;
    principal?: string;
  },
): Promise<{
  query: string;
  results: MemorySearchResult[];
  count: number;
  scope?: "all";
  inventoryComplete?: boolean;
}> {
  const { query, namespace, maxResults, mode, principal, scope } = request;
  if (scope !== undefined && scope !== "all") throw new EngramAccessInputError("unsupported search scope");
  if (scope === "all" && (
    !deps.namespacesEnabled || namespace != null || request.collection != null || (mode != null && mode !== "search")
  )) throw new EngramAccessInputError("scope=all requires namespace support and ordinary search without namespace or collection");
  // BOTH branches take the mode, and only the flat one reaches
  // `assertFlatCorpusOptions` — validate here so a namespaced request cannot
  // rank differently on a typo, and before any budget short-circuit.
  assertMemorySearchMode(mode);
  assertMemorySearchLimit(maxResults);
  const collection = request.collection?.trim();
  if (request.collection !== undefined && !collection) {
    throw new EngramAccessInputError("collection must be a non-empty string");
  }
  let searchNamespaces: string[] = [];
  let inventoryComplete = false;
  const privateVisibilityCache = new Map<string, boolean>();
  // `as_of_ts` ingestion rewind: validate at the boundary (rule 51) BEFORE any
  // backend retrieval runs — a malformed anchor must surface as
  // `EngramAccessInputError`, never a backend error after wasted work.
  let asOfTsMs: number | undefined;
  if (request.asOfTs !== undefined && request.asOfTs !== null) {
    try {
      asOfTsMs = parseRewindTimestamp(request.asOfTs);
    } catch (error) {
      throw new EngramAccessInputError(error instanceof Error ? error.message : String(error));
    }
  }
  if (asOfTsMs !== undefined && !deps.memoryCreatedOnOrBefore) {
    throw new EngramAccessInputError("as_of_ts requires a memory backend that reports creation time");
  }
  const anchorMs = asOfTsMs;
  const results = await runScopedMemorySearch({
    query, collection, mode,
    namespacesEnabled: deps.namespacesEnabled,
    isExcluded: deps.isExcluded,
    filterPrivate: (results) => deps.filterPrivate(
      results,
      searchNamespaces,
      !deps.namespacesEnabled &&
        collection !== undefined &&
        collection !== "global" &&
        !deps.memoryCollections.includes(collection),
      privateVisibilityCache,
    ),
    budget: maxResults ?? deps.defaultBudget,
    sendInitialLimit: maxResults !== undefined,
    authorizeScope: async () => {
      if (!deps.namespacesEnabled) {
        // Validate the option combination here too: a zero budget must not be
        // a way to slip an invalid request past the check.
        assertFlatCorpusOptions(mode, collection);
        return deps.authorizeFlatCorpus(namespace, principal);
      }
      if (scope === "all") {
        if (!principal || !deps.authorizeAllNamespaces) {
          throw new EngramAccessInputError("an authenticated principal is required for scope=all");
        }
        ({ namespaces: searchNamespaces, inventoryComplete } = await deps.authorizeAllNamespaces(principal));
      } else {
        searchNamespaces = await deps.authorizeNamespaces(namespace, principal, collection);
      }
    },
    flatCorpus: (limit) =>
      runFlatCorpusMemorySearch({
        query, maxResults: limit, collection, mode,
        searchAcrossNamespaces: (p) => deps.searchAcrossNamespaces(p),
        searchGlobal: (q, globalLimit) => deps.searchGlobal(q, globalLimit),
        search: (q, coll, searchLimit) => deps.search(q, coll, searchLimit),
      }),
    namespaced: (limit) =>
      runMemorySearchFanout({
        query, maxResults: limit, principal, collection, mode,
        requestedNamespace: namespace,
        namespaces: searchNamespaces,
        search: (p) => deps.searchAcrossNamespaces(p),
      }),
    // The rewind gate runs inside the replenishment loop so post-anchor hits
    // release budget for eligible hits ranked behind them.
    isEligible:
      anchorMs === undefined
        ? undefined
        : // SAFETY: memoryCreatedOnOrBefore presence is asserted above whenever anchorMs is set.
          (hit) => deps.memoryCreatedOnOrBefore!(hit.path, hit.namespace, anchorMs),
  });
  const response = { query, results, count: results.length };
  if (scope !== "all") return response;
  return { ...response, scope, inventoryComplete };
}
