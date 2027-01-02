import path from "node:path";
import { raceAbort, throwIfAborted } from "../abort-error.js";
import { type CapabilitySet, resolveIndexingCapabilities, resolveQmdCapabilities } from "../capabilities.js";
import { log } from "../logger.js";
import { openProjectionReadonly } from "../memory-projection-store.js";
import { createProjectedPathResolver } from "../projected-memory-path.js";
import { buildQmdRecallCacheKey, getCachedQmdRecall, getHotQuery, setCachedQmdRecall, setHotQuery } from "../qmd-recall-cache.js";
import { emitRecallTiming } from "../recall-attempt-timing.js";
import {
  compactRecallContextFromBuckets, decideRecallContextComposition, notifyContextComposition,
} from "../recall-composition-decision.js";
import { createEnrichmentAbortHandle } from "../recall-enrichment-promise.js";
import { MEMORY_ID_PATTERN } from "../recall-handles.js";
import { shouldRecordRecallAuthorityHistory } from "../recall-navigation-config.js";
import { parseRecallSearchQuery, type RecallSearchQuery, scoreRecallSearchText } from "../recall-tokenization.js";
import type { BetterSqlite3Database } from "../runtime/better-sqlite.js";
import type { SearchDegradation, SearchQueryOptions } from "../search/port.js";
import type { QmdSearchResult, RecallPlanMode } from "../types.js";
import { isSupportPassportPrivateMemory } from "../support-passport/card-projection.js";
import { readMemoryUnlessUnchanged } from "../unchanged-memory-reads.js";
import { sleepAbortable } from "../utils/sleep.js";
import { isGenericRecallExcludedPath } from "./generic-recall-paths.js";
import type { QueryAwarePrefilter, RecallInvocationOptions } from "./orchestrator-helpers.js";
import type { RecallInternalDeps } from "./recall-internal-deps.js";
import { fetchQmdMemoryResultsWithRecognitionSwap } from "./recall-recognition-search.js";
import type { RecallSectionBuckets } from "./recall-section-coordinator.js";

// Reserve time for authorization, hydration and the HTTP response inside the 150 ms target.
export const INTERACTIVE_RECALL_MS = 130;
// Live QMD hybrid search on real indexes takes 44-160 ms (issue #3843 regression: 30 ms aborted
// every live search). Defaults stay overridable per-deploy through config below.
export const QMD_MS_DEFAULT = 400;
export const LOCAL_READ_MS_DEFAULT = 250;
// Once local memory has something to say, a slow QMD search gets this long, not its full budget.
export const QMD_HEDGE_MS_DEFAULT = 700;
const QMD_MS = readEnvMs("REMNIC_RECALL_QMD_MS") ?? QMD_MS_DEFAULT;
export const LOCAL_READ_MS = readEnvMs("REMNIC_RECALL_LOCAL_READ_MS") ?? LOCAL_READ_MS_DEFAULT;

/**
 * Live deadline budget for the interactive HTTP ceiling: the env-resolved
 * QMD + local-read budgets, floored at the interactive reserve. Computed per
 * call so deploy overrides raised above the defaults still fit inside the
 * ceiling the envelope advertises.
 */
export function resolveInteractiveBudgetCeilingMs(): number {
  const qmdMs = readEnvMs("REMNIC_RECALL_QMD_MS") ?? QMD_MS_DEFAULT;
  const localReadMs = readEnvMs("REMNIC_RECALL_LOCAL_READ_MS") ?? LOCAL_READ_MS_DEFAULT;
  return Math.max(INTERACTIVE_RECALL_MS, qmdMs + localReadMs);
}

function readEnvMs(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  // Node clamps setTimeout delays above 2^31 - 1 to 1 ms; reject them.
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647
    ? value
    : undefined;
}
const MAX_LOCAL_CANDIDATES = 48;
/**
 * The waits before another look at a locked projection. A commit locks readers out for a few
 * milliseconds, and so does the last connection to close under WAL (#3997). Together 30 ms,
 * so a longer lock costs recall little before it falls back to the newest memories.
 */
const LOCKED_PROJECTION_WAITS_MS = [2, 4, 8, 16] as const;
const QMD_REPROBE_COOLDOWN_MS = 60_000;

interface RecallPlan {
  prompt: string;
  sessionKey?: string;
  options: RecallInvocationOptions;
  caps: CapabilitySet;
  retrievalQuery: string;
  recallMode: RecallPlanMode;
  recallNamespaces: string[];
  selfNamespace: string;
  recallResultLimit: number;
  qmdFetchLimit: number;
  qmdHybridFetchLimit: number;
  qmdSearchOptions?: SearchQueryOptions;
  namespacesEnabled: boolean;
  asOfMs?: number;
  stateViewActive?: boolean;
  recallStart: number;
  traceId: string;
  timings: Record<string, string>;
  policyVersion: string;
  minimumFallback: boolean;
}

interface Candidates {
  rows: QmdSearchResult[];
  source: "hot_qmd" | "qmd_cache" | "local_fts5" | "local_lexical";
}

/**
 * The projection supplies paths only. A busy writer or an older schema must not block recall,
 * so a lock is waited out between tries, never inside one, and only for a moment.
 */
async function projectedPaths(dir: string, query: RecallSearchQuery, signal: AbortSignal): Promise<string[]> {
  for (const waitMs of LOCKED_PROJECTION_WAITS_MS) {
    const paths = searchProjection(dir, query);
    if (paths) return paths;
    await sleepAbortable(waitMs, signal);
  }
  const paths = searchProjection(dir, query);
  if (!paths) log.debug("Recall projection stayed locked, using the local window");
  return paths ?? [];
}

function projectedRelatives(db: BetterSqlite3Database, dir: string, query: RecallSearchQuery) {
  const build = db.prepare<[], { value: string }>("SELECT value FROM meta WHERE key='rebuiltAt'").get();
  const key = build && JSON.stringify(["fts", dir, build.value]);
  const ids = key && getHotQuery<string[]>(key);
  if (ids) {
    // Recheck policy and paths inside this read transaction, never replay snippets.
    return db.prepare<[string], { path_rel: string }>(`
      SELECT m.path_rel FROM json_each(?) hits JOIN memory_current m ON m.memory_id = hits.value
      WHERE m.path_valid = 1 AND m.private_record = 0 ORDER BY hits.key
    `).all(JSON.stringify(ids));
  }
  const search = db.prepare<[string, number], { memory_id: string; path_rel: string }>(`
    SELECT m.memory_id, m.path_rel FROM recall_fts f JOIN memory_current m ON m.rowid = f.rowid
    WHERE recall_fts MATCH ? AND m.path_valid = 1 AND m.private_record = 0 LIMIT ?
  `);
  const quote = (text: string) => `"${text.replaceAll('"', '""')}"`;
  const groups = query.termGroups.map(group => `(${group.map(quote).join(" OR ")})`);
  // Quoted phrases go to FTS verbatim and come first; prose terms still widen the set.
  const rows = query.phrases.length
    ? search.all(query.phrases.map(quote).join(" OR "), MAX_LOCAL_CANDIDATES) : [];
  if (groups.length) {
    let matches = search.all(groups.join(" AND "), MAX_LOCAL_CANDIDATES);
    if (!matches.length && groups.length > 1) matches = search.all(groups.join(" OR "), MAX_LOCAL_CANDIDATES);
    rows.push(...matches);
  }
  if (key) setHotQuery(key, rows.map(row => row.memory_id));
  return rows;
}

/** Null when another connection has the projection locked. Every other failure is an empty result. */
export function searchProjection(dir: string, query: RecallSearchQuery): string[] | null {
  const db = openProjectionReadonly(dir);
  if (!db) return [];
  try {
    db.pragma("busy_timeout = 0");
    // A projection built before the FTS migration has no recall_fts table; fall through to the
    // non-FTS lexical window instead of failing the whole recall (live regression #3843).
    const hasFts = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_fts'")
      .get();
    if (!hasFts) return [];
    const rows = projectedRelatives(db, dir, query);
    if (rows.length === 0) return [];
    const resolvePath = createProjectedPathResolver(dir);
    return [...new Set(rows.map(row => row.path_rel))].slice(0, MAX_LOCAL_CANDIDATES)
      .filter(relative => resolvePath(relative) !== null)
      .map(relative => path.resolve(dir, relative));
  } catch (error) {
    // SQLITE_BUSY, or SQLITE_BUSY_RECOVERY while another connection sets up the WAL.
    if (error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_BUSY")) return null;
    log.debug(`Recall projection unavailable, using the local window: ${error}`);
    return [];
  } finally {
    db.close();
  }
}

async function localCandidates(
  deps: RecallInternalDeps, plan: RecallPlan, prefilter: QueryAwarePrefilter | undefined, signal: AbortSignal,
): Promise<Candidates> {
  const query = parseRecallSearchQuery(plan.retrievalQuery);
  if (!query.termGroups.length && !query.phrases.length) return { rows: [], source: "local_lexical" };
  const readNamespace = async (namespace: string) => {
    const storage = await deps.storageRouter.storageFor(namespace);
    throwIfAborted(signal);
    const allowed = (file: string) => deps.namespaceFromPath(file) === namespace
      && (!prefilter?.candidatePaths || prefilter.candidatePaths.has(file))
      && !isGenericRecallExcludedPath(file, deps.config, "filesystem");
    const paths = (await projectedPaths(storage.dir, query, signal)).filter(allowed);
    const memories = paths.length
      ? await Promise.all(paths.map(file => readMemoryUnlessUnchanged(storage, file)))
      : (await storage.readMemoriesWindow({ maxMemories: MAX_LOCAL_CANDIDATES, reuseUnchanged: true, abortSignal: signal })).memories;
    throwIfAborted(signal);
    const rows: QmdSearchResult[] = [];
    for (const memory of memories) {
      if (!memory || !allowed(memory.path) || isSupportPassportPrivateMemory(memory)) continue;
      const { content, frontmatter } = memory;
      const score = scoreRecallSearchText(query, `${content.slice(0, 4096)} ${frontmatter.tags?.join(" ") ?? ""}`);
      if (score) rows.push({
        namespace, path: memory.path, docid: frontmatter.id, origin: frontmatter.origin,
        snippet: content.slice(0, 400).replace(/\n/g, " "), score,
      });
    }
    return { rows, indexed: paths.length > 0 };
  };
  const groups = await Promise.all(plan.recallNamespaces.map(namespace =>
    raceAbort(readNamespace(namespace), signal).catch(error => {
      if (!signal.aborted) log.warn(`Local recall failed for ${namespace}: ${error}`);
      return { rows: [], indexed: false };
    }),
  ));
  return {
    rows: groups.flatMap(group => group.rows).sort((a, b) => b.score - a.score),
    source: groups.some(group => group.indexed && group.rows.length) ? "local_fts5" : "local_lexical",
  };
}

function scopeInteractiveRows(deps: RecallInternalDeps, plan: RecallPlan, rows: QmdSearchResult[]) {
  return rows.filter(row => plan.recallNamespaces.includes(row.namespace ?? deps.namespaceFromPath(row.path))
    && !isGenericRecallExcludedPath(row.path, deps.config, "qmd"));
}

async function admitInteractiveRows(
  deps: RecallInternalDeps, plan: RecallPlan, rows: QmdSearchResult[], signal: AbortSignal,
): Promise<QmdSearchResult[]> {
  const scoped = scopeInteractiveRows(deps, plan, rows);
  if (!scoped.length) return [];
  const admitted: QmdSearchResult[] = [];
  const batchSize = Math.max(plan.qmdFetchLimit, 8);
  for (let start = 0; start < scoped.length && admitted.length < plan.qmdFetchLimit; start += batchSize) {
    const safe = await deps.filterSearchResultsForRecall(scoped.slice(start, start + batchSize), undefined, {
      asOfMs: plan.asOfMs, stateViewActive: plan.stateViewActive, abortSignal: signal,
      dropUnresolved: true, recallNamespaces: plan.recallNamespaces, requestingConnector: plan.options.sourceConnector,
    });
    for (const row of safe.results) {
      admitted.push(row);
      if (admitted.length >= plan.qmdFetchLimit) break;
    }
  }
  return admitted;
}

async function maybeReprobeQmd(deps: RecallInternalDeps, signal: AbortSignal): Promise<void> {
  if (deps.qmd.isAvailable()) return;
  const now = Date.now();
  if (deps.lastQmdReprobeAtMs && now - deps.lastQmdReprobeAtMs < QMD_REPROBE_COOLDOWN_MS) return;
  deps.lastQmdReprobeAtMs = now;
  const reprobe = createEnrichmentAbortHandle(signal, Math.min(QMD_MS, 8));
  try {
    await raceAbort(deps.qmd.probe(), reprobe.signal);
  } catch (error) {
    throwIfAborted(signal);
    log.debug(`Interactive QMD reprobe skipped: ${error}`);
  } finally {
    reprobe.dispose();
  }
}

async function retrieve(deps: RecallInternalDeps, plan: RecallPlan, failures: SearchDegradation[]): Promise<Candidates> {
  const { config } = deps;
  const { retrievalQuery, recallNamespaces, recallMode, qmdFetchLimit, qmdSearchOptions, options } = plan;
  if (!recallNamespaces.length) return { rows: [], source: "local_lexical" };
  const prefilter = resolveIndexingCapabilities(config).queryAwareIndexing
    ? await deps.buildQueryAwarePrefilter(retrievalQuery, recallNamespaces) : undefined;
  if (prefilter?.candidatePaths?.size === 0) return { rows: [], source: "local_lexical" };
  // The cache stores admitted rows, so a request's admission context must be
  // part of the key — re-admission can only drop rows, never restore the ones
  // a different asOf/stateView/connector would have kept.
  const key = buildQmdRecallCacheKey({
    query: retrievalQuery, namespaces: recallNamespaces, recallMode, maxResults: qmdFetchLimit,
    memoryDir: config.memoryDir, searchOptions: qmdSearchOptions,
    searchStrategy: config.qmdSearchStrategy, subprocessStrategy: config.qmdSubprocessStrategy,
    collection: "interactive",
    asOfMs: plan.asOfMs, stateViewActive: plan.stateViewActive,
    requestingConnector: options.sourceConnector,
  });
  const cached = getCachedQmdRecall<QmdSearchResult[]>(key, {
    freshTtlMs: config.qmdRecallCacheTtlMs, staleTtlMs: config.qmdRecallCacheStaleTtlMs,
  });
  const startedMs = Date.now();
  const local = createEnrichmentAbortHandle(options.abortSignal, LOCAL_READ_MS);
  const qmd = createEnrichmentAbortHandle(options.abortSignal,
    Math.min(QMD_MS, config.recallEnrichmentDeadlineMs || QMD_MS));
  if (cached?.source === "fresh") {
    try {
      const admitted = await admitInteractiveRows(deps, plan, cached.value, local.signal);
      return { rows: admitted, source: "hot_qmd" };
    } finally {
      local.dispose();
      qmd.dispose();
    }
  }
  // A full result may still fail the confidence gate downstream; only cancel
  // the sibling search when enough admitted rows can pass it.
  const passesGate = (admitted: QmdSearchResult[]) => !plan.caps.recallConfidenceGate
    || admitted.some(row => row.score >= deps.config.recallConfidenceGateThreshold);
  let hedge: NodeJS.Timeout | undefined;
  let hedged = false;
  let qmdSettled = false;
  const readLocal = async (signal: AbortSignal): Promise<Candidates> => {
    const current = await localCandidates(deps, plan, prefilter, signal);
    return { rows: await admitInteractiveRows(deps, plan, current.rows, signal), source: current.source };
  };
  const fallback = readLocal(local.signal).then(current => {
    if (current.rows.length >= plan.recallResultLimit && passesGate(current.rows)) qmd.cancel();
    else if (current.rows.length && !qmdSettled && passesGate(current.rows)) {
      const hedgeMs = readEnvMs("REMNIC_RECALL_QMD_HEDGE_MS") ?? QMD_HEDGE_MS_DEFAULT;
      hedge = setTimeout(() => {
        hedged = true;
        qmd.cancel();
      }, Math.max(0, hedgeMs - (Date.now() - startedMs)));
    }
    return current;
  }).finally(local.dispose)
    // Early returns leave `fallback` un-awaited; it must never reject in
    // the background (a mid-flight `local.cancel()` turns the admission
    // throw into an unhandled rejection).
    .catch((): Candidates => ({ rows: [], source: "local_lexical" }));
  let partialAdmitted: QmdSearchResult[] = [];
  try {
    await maybeReprobeQmd(deps, options.abortSignal ?? AbortSignal.timeout(QMD_MS));
    if (!deps.qmd.isAvailable()) {
      failures.push({ backend: "qmd", code: "backend_unavailable" });
    } else {
      const rows = await raceAbort(fetchQmdMemoryResultsWithRecognitionSwap(
        deps, retrievalQuery, qmdFetchLimit, plan.qmdHybridFetchLimit, {
          namespacesEnabled: plan.namespacesEnabled, recallNamespaces, resolveNamespace: p => deps.namespaceFromPath(p),
          queryAwarePrefilter: prefilter, searchOptions: qmdSearchOptions, abortSignal: qmd.signal,
          onDegradation: d => { if (!qmd.signal.aborted) failures.push(d); },
        },
      ), qmd.signal);
      const admitted = await admitInteractiveRows(deps, plan, rows, qmd.signal);
      if (admitted.length >= plan.recallResultLimit && passesGate(admitted)) {
        local.cancel();
        if (!failures.length) setCachedQmdRecall(key, admitted, { maxEntries: config.qmdRecallCacheMaxEntries });
        return { rows: admitted, source: "hot_qmd" };
      }
      partialAdmitted = admitted;
    }
  } catch (error) {
    throwIfAborted(options.abortSignal);
    if (qmd.timedOut || hedged || !qmd.signal.aborted) {
      failures.push({ backend: "qmd", code: qmd.timedOut || hedged ? "deadline_exceeded" : "backend_error" });
      log.debug(`Interactive recall used fallback: ${error}`);
    }
  } finally {
    qmdSettled = true;
    clearTimeout(hedge);
    qmd.dispose();
  }
  let current = await fallback;
  // QMD failed or found nothing, and the parallel local read ran out of time:
  // read again now, inside what is left of this request's budget.
  if (!current.rows.length && (failures.length || !partialAdmitted.length) && local.timedOut) {
    throwIfAborted(options.abortSignal);
    const remainingMs = resolveInteractiveBudgetCeilingMs() - (Date.now() - startedMs);
    // The initial local slice is not a minimum for a retry. A zero timeout
    // would not arm the child timer at all.
    if (remainingMs > 0) {
      const retry = createEnrichmentAbortHandle(options.abortSignal, remainingMs);
      try {
        current = await raceAbort(readLocal(retry.signal), retry.signal);
      } catch (error) {
        throwIfAborted(options.abortSignal);
        log.debug(`Interactive local recall retry failed: ${error}`);
      } finally {
        retry.dispose();
      }
    }
  }
  if (current.rows.length) return current;
  // Partial hot-QMD results beat a stale snapshot and beat nothing.
  if (partialAdmitted.length) return { rows: partialAdmitted, source: "hot_qmd" };
  if (!cached) return current;
  // Stale hits still need admission from storage; they do not start a new
  // retrieval window after the live searches have spent it.
  const remainingMs = resolveInteractiveBudgetCeilingMs() - (Date.now() - startedMs);
  if (remainingMs <= 0) return current;
  const stale = createEnrichmentAbortHandle(options.abortSignal, Math.min(LOCAL_READ_MS, remainingMs));
  try {
    const admitted = await raceAbort(admitInteractiveRows(deps, plan, cached.value, stale.signal), stale.signal);
    return { rows: admitted, source: "qmd_cache" };
  } catch (error) {
    throwIfAborted(options.abortSignal);
    if (!stale.timedOut) throw error;
    return current;
  } finally {
    stale.dispose();
  }
}

/** Only search and memory admission run on the interactive path. All candidate sources use the same policy. */
export async function runInteractiveRecall(deps: RecallInternalDeps, plan: RecallPlan): Promise<string> {
  const { options, recallNamespaces, selfNamespace, retrievalQuery, recallResultLimit, sessionKey, caps } = plan;
  const failures: SearchDegradation[] = [];
  const buckets: RecallSectionBuckets = new Map();
  const hits = recallResultLimit > 0 ? await retrieve(deps, plan, failures) : undefined;
  throwIfAborted(options.abortSignal);
  if (hits?.rows.length) {
    const safe = await deps.filterSearchResultsForRecall(hits.rows, undefined, {
      asOfMs: plan.asOfMs, stateViewActive: plan.stateViewActive, abortSignal: options.abortSignal,
      dropUnresolved: true, recallNamespaces, requestingConnector: options.sourceConnector,
    });
    const trusted = await deps.applyTrustScoreToBranch(
      safe.results, recallNamespaces, caps, hits.source, safe.memoryByPath, options.abortSignal,
    );
    const results = deps.diversifyAndLimitRecallResults("memories", trusted.results, recallResultLimit, retrievalQuery, caps);
    if (results.length && (!caps.recallConfidenceGate || results[0].score >= deps.config.recallConfidenceGateThreshold)) {
      deps.publishRecallResults({
        title: "Relevant Memories", results, sectionBuckets: buckets, retrievalQuery, sessionKey,
        stateViewActive: plan.stateViewActive, asOfMs: plan.asOfMs, trustByPath: trusted.trustByPath,
      });
    }
  }
  throwIfAborted(options.abortSignal);
  const maxChars = deps.getRecallBudgetChars(options.budgetCharsOverride);
  const assembled = deps.assembleRecallSections(buckets, maxChars);
  const text = assembled.sections.join("\n\n---\n\n");
  const { composition, context, truncated } = decideRecallContextComposition({
    context: text, compactContext: compactRecallContextFromBuckets(buckets), maxChars,
    backendDegradations: failures, qmdExpected: deps.config.searchBackend !== "noop" && resolveQmdCapabilities(deps.config).qmd,
  });
  options.degradationSink?.push(...failures);
  notifyContextComposition(options.onContextComposition, composition, err => log.warn(`Recall observer: ${err}`),
    composition.context === text.trim() ? assembled.renderedMemories : undefined);
  const memories = assembled.includedMemories;
  const ids = memories.map(row => row.id);
  const latencyMs = Date.now() - plan.recallStart;
  const timings = { ...plan.timings, total: `${latencyMs}ms` };
  emitRecallTiming(deps.config, { ...timings, timestamp: new Date().toISOString(), namespace: selfNamespace });
  const fallback = ids.length > 0 && hits?.source !== "hot_qmd";
  const source = ids.length === 0 ? "none" : fallback ? "cold_fallback" : "hot_qmd";
  const sourcesUsed = deps.collectLastRecallSources(buckets, source);
  if (fallback && hits) sourcesUsed.push(hits.source);
  deps.trackMemoryAccess(ids, memories.map(row => row.path), memories.map(row => row.namespace));
  deps.trackRecallBackgroundWrite(deps.lastRecall.record({
    sessionKey: sessionKey ?? "", query: plan.prompt, memoryIds: ids, includedMemories: memories,
    namespace: selfNamespace, recallNamespaces, traceId: plan.traceId, plannerMode: plan.recallMode,
    requestedMode: options.mode, source, fallbackUsed: fallback || plan.minimumFallback, sourcesUsed,
    latencyMs, timings, policyVersion: plan.policyVersion, onSnapshot: options.onSnapshot,
    appendImpression: ids.length > 0 || deps.config.recordEmptyRecallImpressions,
    backendDegradations: failures.length ? failures : undefined,
    budgetsApplied: deps.buildLastRecallBudgetSummary({
      requestedTopK: options.topK, recallResultLimit, qmdFetchLimit: plan.qmdFetchLimit,
      qmdHybridFetchLimit: plan.qmdHybridFetchLimit, finalContextChars: context.length,
      truncated: truncated || assembled.truncated, includedSections: assembled.includedIds,
      omittedSections: assembled.omittedIds, omittedMemoryIds: assembled.omittedMemoryIds,
    }),
  }), "last recall record");
  if (sessionKey && shouldRecordRecallAuthorityHistory(deps.config)) {
    const eligible = ids.filter(id => MEMORY_ID_PATTERN.test(id));
    if (eligible.length) deps.trackRecallBackgroundWrite(deps.handleHistory.record(sessionKey, eligible), "handle history");
  }
  return context;
}
