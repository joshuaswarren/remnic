/**
 * recall-search-latency-fixture.ts — offline latency fixture for the three
 * recall search paths: the local FTS5 projection, QMD, and the hybrid top-up.
 *
 * The sibling `recall-latency-fixture.ts` measures the recall *entry*
 * coordinator (standing block, namespace routing) and the QMD index-health
 * probe, but it stubs `recallInternal`, so no leg in it runs a search. This
 * fixture closes that gap: every leg below runs a real search path against a
 * deterministic seeded corpus, with no network, no LLM, and no `qmd` binary.
 *
 * What is measured, and what is deliberately not:
 * - Cold legs run a real search: FTS5 through the projection query, QMD
 *   through our own request build, admission and render on top of a stubbed
 *   transport, hybrid through the pipeline's top-up merge. QMD's own latency
 *   is external and is not in the budget; a stub that answers instantly
 *   isolates the part we own.
 * - Warm legs repeat the cold sample's query, so they measure the warm answer
 *   path: the access layer's recall cache and the QMD search cache. That is
 *   the contract a live warm turn gets, and it is named "warm" everywhere the
 *   1 s budget is claimed.
 * - The QMD client leg drives `QmdClient.search` against a fake daemon
 *   session, keeping the real MCP result parse and the search cache in the
 *   timings.
 *
 * Every leg is deterministic: fixed corpus text, fixed query shape, fixed
 * sample count, and a different seeded subject per cold sample so no leg
 * inherits another leg's cached answer. One untimed warmup recall precedes
 * each leg so the timed samples measure steady-state search, and a sample
 * that missed its path's source is retried once, because a host-starved
 * local-read budget expiring is host noise, not the regression being hunted.
 * The report carries what each leg
 * actually did — which sources answered, how many top-ups ran, and how many
 * samples missed the source the leg claims — so a gate can refuse a leg that
 * silently stopped exercising the path it claims to measure.
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { EngramAccessService } from "../access-service.js";
import { parseConfig } from "../config.js";
import { rebuildMemoryProjection } from "../maintenance/rebuild-memory-projection.js";
import { Orchestrator } from "../orchestrator.js";
import { QmdClient } from "../qmd.js";
import { composeMemoryEnvelope } from "../write-envelope.js";
import type { MemoryFile, QmdSearchResult } from "../types.js";

/** The recall budget every leg is gated on (Joshua #15458/#15509). */
export const RECALL_SEARCH_LATENCY_BUDGET_MS = 1000;

/** Samples per leg; the gate reads the median so one GC pause is not a failure. */
export const RECALL_SEARCH_LATENCY_SAMPLES = 5;

/** Seeded memories per harness. Big enough that a full-corpus scan is visible. */
export const RECALL_SEARCH_CORPUS_SIZE = 200;

/** Results the stubbed QMD daemon answers the client leg with. */
export const RECALL_SEARCH_QMD_RESULTS = 24;

/**
 * Primary results on the hybrid leg. Deliberately below any fetch limit the
 * plan can pick, so the pipeline's hybrid top-up always runs; a leg that
 * returned enough primary rows would silently measure the plain QMD path.
 */
export const RECALL_SEARCH_HYBRID_PRIMARY_RESULTS = 1;

/**
 * First seeded subject each leg asks about. The legs never share a subject, so
 * no leg can be answered from another leg's cached recall answer.
 */
const FTS5_SUBJECT_BASE = 7;
const QMD_SUBJECT_BASE = 20;
export const HYBRID_SUBJECT_BASE = 40;

/** The query shape every leg recalls, pinned to one seeded subject. */
export function recallQuery(subject: number): string {
  return `Which launch protocol does Subject${subject} follow?`;
}

export interface SearchLatencyLeg {
  name: string;
  samples: number;
  minMs: number;
  medianMs: number;
  maxMs: number;
}

export interface RecallSearchLatencyReport {
  legs: SearchLatencyLeg[];
  corpusSize: number;
  /** Union of the sources each leg's recalls reported, keyed by leg name. */
  sourcesUsed: Record<string, string[]>;
  /** Samples per leg whose sources did NOT include the leg's required source. */
  sourceMisses: Record<string, number>;
  /** Retries per sample key, spent when a sample missed its required source. */
  sourceRetries: Record<string, number>;
  /** Hybrid top-up calls per leg name. */
  hybridTopUpCalls: Record<string, number>;
  /** Queries the stubbed namespace router received, keyed by mode. */
  routerQueries: Record<string, string[]>;
  /** Results the stubbed QMD transport answers with. */
  qmdResultCount: number;
}

export interface RecallSearchLatencyOptions {
  corpusSize?: number;
  samples?: number;
}

/** Deterministic corpus line: no clock, no randomness, stable across runs. */
function corpusContent(index: number): string {
  return (
    `Subject${index} follows the synthetic launch protocol number ${index} and ` +
    `reviews the deployment checklist before every release.`
  );
}

function qmdResultFor(memory: MemoryFile, rank: number): QmdSearchResult {
  return {
    docid: memory.frontmatter.id,
    path: memory.path,
    score: Math.max(0.1, 0.95 - rank * 0.001),
    snippet: memory.content.slice(0, 200).replace(/\n/g, " "),
    transport: "daemon",
  };
}

async function timeIt<T>(fn: () => Promise<T>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

async function timeItValue<T>(fn: () => Promise<T>): Promise<[number, T]> {
  const t0 = performance.now();
  const value = await fn();
  return [performance.now() - t0, value];
}

function leg(name: string, ms: number[]): SearchLatencyLeg {
  if (ms.length === 0) throw new Error(`no samples were recorded for ${name}`);
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    name,
    samples: ms.length,
    minMs: sorted[0],
    medianMs: sorted[Math.floor(sorted.length / 2)],
    maxMs: sorted[sorted.length - 1],
  };
}

interface RouterCall {
  mode: string;
  query: string;
  maxResults?: number;
}

interface Harness {
  orchestrator: Orchestrator;
  service: EngramAccessService;
  memories: MemoryFile[];
  hybridCalls: () => number;
  routerCalls: () => RouterCall[];
  stubQmd: (primary: QmdSearchResult[], hybrid: QmdSearchResult[]) => void;
  disableQmd: () => void;
}

/** One seeded store with a real memory projection, shared by every leg. */
async function makeHarness(memoryDir: string, corpusSize: number): Promise<Harness> {
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "latency-fixture-not-used",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      qmdEnabled: true,
      qmdSearchStrategy: "hybrid",
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
      namespacesEnabled: false,
      recallRecognitionTier: false,
    }),
  );
  try {
    // Stub the daemon probe BEFORE initialize(): on a host with qmd installed
    // the startup probe would exec the real binary and could register this
    // throwaway memoryDir as a host collection. probe=false also skips the
    // startup collection ensure and swaps deps.qmd to NoopSearchBackend, which
    // stubQmd re-arms below once init is done.
    orchestrator.qmd.probe = async () => false;
    orchestrator.qmd.isAvailable = () => false;
    await orchestrator.initialize();
    for (let index = 0; index < corpusSize; index += 1) {
      const envelope = composeMemoryEnvelope(
        { category: "fact", content: corpusContent(index) },
        { source: "recall-search-latency-fixture" },
      );
      await orchestrator.storage.writeSealedMemory(envelope);
    }
    await rebuildMemoryProjection({
      memoryDir,
      storage: orchestrator.storage,
      dryRun: false,
    });
    const memories = await orchestrator.storage.readAllMemories();

    let hybridCalls = 0;
    const routerCalls: RouterCall[] = [];
    const qmd = orchestrator.qmd;
    // The recall pipeline reaches QMD through the namespace search router, which
    // builds its own backend per namespace — not through `orchestrator.qmd`. The
    // router is the seam to stub: `Orchestrator` wires it into recall deps as a
    // closure over `this.searchAcrossNamespaces`, so replacing the method here
    // replaces what recall calls, and `mode: "hybrid"` is the top-up leg.
    const stubQmd = (primary: QmdSearchResult[], hybrid: QmdSearchResult[]): void => {
      qmd.probe = async () => true;
      qmd.isAvailable = () => true;
      orchestrator.searchAcrossNamespaces = async (options) => {
        routerCalls.push({
          mode: options.mode ?? "search",
          query: options.query,
          maxResults: options.maxResults,
        });
        // A fresh copy per call: the pipeline sorts and dedupes results, so a
        // shared array would let one sample corrupt the next.
        if (options.mode === "hybrid") {
          hybridCalls += 1;
          return hybrid.map((result) => ({ ...result }));
        }
        return primary.map((result) => ({ ...result }));
      };
    };
    const disableQmd = (): void => {
      qmd.probe = async () => false;
      qmd.isAvailable = () => false;
    };

    return {
      orchestrator,
      service: new EngramAccessService(orchestrator),
      memories,
      hybridCalls: () => hybridCalls,
      routerCalls: () => routerCalls,
      stubQmd,
      disableQmd,
    };
  } catch (error) {
    // A half-initialized orchestrator holds sqlite handles and timers.
    await orchestrator.destroy();
    throw error;
  }
}

/** An MCP `query` tool result shaped like the daemon's, for the client leg. */
function mcpPayload(count: number) {
  const results = Array.from({ length: count }, (_, rank) => ({
    docid: `doc${rank}`,
    file: `facts/doc${rank}.md`,
    snippet: `body of document ${rank} about the synthetic launch protocol`,
    score: Math.max(0.1, 0.95 - rank * 0.01),
  }));
  return { content: [{ type: "text", text: JSON.stringify({ results }) }] };
}

/** `QmdClient.search` against a fake daemon session: real parse, real cache. */
async function qmdClientLegs(dir: string, samples: number, results: number) {
  const client = new QmdClient("recall-search-latency", results, {
    qmdPath: path.join(dir, "qmd-does-not-exist"),
    qmdFallbackPaths: [],
    qmdDaemonTimeoutMs: 60_000,
  });
  const daemonSession = {
    isActive: () => true,
    isLoading: () => false,
    calls: 0,
    callTool: async () => {
      daemonSession.calls += 1;
      return mcpPayload(results);
    },
  };
  // SAFETY: the leg drives the daemon path with no real qmd process; these are
  // the only private members `search()` reads for availability and transport,
  // and a stdio session answers exactly isActive/isLoading/callTool, so the
  // fake above is the whole contract this fixture needs.
  Object.assign(client, { available: true, daemonAvailable: true, daemonSession });

  const cold: number[] = [];
  const warm: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    // A distinct query per sample keeps the cold leg off the QMD search cache.
    const query = `${recallQuery(index)} sample ${index}`;
    const callsBeforeCold = daemonSession.calls;
    const [coldMs, coldResult] = await timeItValue(() => client.search(query));
    cold.push(coldMs);
    // The leg must actually parse the fake daemon's payload: an empty answer
    // would let the leg pass while measuring nothing.
    if (coldResult.length !== results) {
      throw new Error(`qmd client cold search returned ${JSON.stringify(coldResult)}, ` +
        `expected ${results} parsed results`);
    }
    if (coldResult[0]?.path !== "facts/doc0.md") {
      throw new Error("qmd client cold search did not return the synthetic payload");
    }
    if (daemonSession.calls !== callsBeforeCold + 1) {
      throw new Error("qmd client cold search did not call the fake daemon");
    }
    const callsBeforeWarm = daemonSession.calls;
    const [warmMs, warmResult] = await timeItValue(() => client.search(query));
    warm.push(warmMs);
    if (warmResult.length !== results) {
      throw new Error("qmd client warm search lost the cached results");
    }
    if (daemonSession.calls !== callsBeforeWarm) {
      throw new Error("qmd client warm search hit the daemon instead of the search cache");
    }
  }
  return { cold: leg("qmd_client_search_cold", cold), warm: leg("qmd_client_search_warm", warm) };
}

export async function runRecallSearchLatencyFixture(
  options: RecallSearchLatencyOptions = {},
): Promise<RecallSearchLatencyReport> {
  const {
    corpusSize = RECALL_SEARCH_CORPUS_SIZE,
    samples = RECALL_SEARCH_LATENCY_SAMPLES,
  } = options;

  if (HYBRID_SUBJECT_BASE + samples > corpusSize) {
    throw new Error(
      `corpusSize ${corpusSize} cannot seed subjects up to ${HYBRID_SUBJECT_BASE + samples - 1}`,
    );
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), "recall-search-latency-"));
  const legs: SearchLatencyLeg[] = [];
  const sourcesUsed: Record<string, string[]> = {};
  const sourceMisses: Record<string, number> = {};
  const sourceRetries: Record<string, number> = {};
  const hybridTopUpCalls: Record<string, number> = {};
  let orchestrator: Orchestrator | undefined;
  try {
    const harness = await makeHarness(path.join(dir, "memory"), corpusSize);
    orchestrator = harness.orchestrator;
    const { service, memories, stubQmd, disableQmd, hybridCalls } = harness;
    const ranked = memories.map((memory, rank) => qmdResultFor(memory, rank));

    // `interactiveRecall` selects the interactive path, which is the one that
    // runs the FTS5 projection query; without it recall takes the full pipeline
    // and can answer from a recent scan instead.
    const recall = async (subject: number, sessionKey: string) => {
      const response = await service.recall({
        query: recallQuery(subject),
        sessionKey,
        interactiveRecall: true,
      });
      return response.sourcesUsed ?? [];
    };

    // One untimed recall before each leg's timed loop: it absorbs the one-time
    // store costs (opening the projection, sqlite page cache, first storage
    // read) so the timed samples measure steady-state search, which is what a
    // regression gate should compare across runs. The warmup uses the subject
    // one below the leg's base, so no timed sample inherits its caches.
    const warmup = async (subjectBase: number): Promise<void> => {
      const subject = subjectBase - 1;
      await recall(subject, `warmup-${subject}`);
    };

    /**
     * One timed sample. A sample whose sources miss the leg's required source
     * is retried once: under host starvation the interactive path's internal
     * 250 ms local-read budget can expire on a correct implementation, and
     * that is host noise, not the regression this gate hunts. The retry's own
     * timing replaces the aborted attempt's, and every retry is counted in
     * the report, so a path that is genuinely broken still fails on its retry.
     */
    const sample = async (
      subject: number,
      sessionKey: string,
      requiredSource: string,
    ): Promise<{ ms: number; sources: string[] }> => {
      const sources: string[] = [];
      const ms = await timeIt(async () => { sources.push(...(await recall(subject, sessionKey))); });
      if (sources.includes(requiredSource)) return { ms, sources };
      sourceRetries[sessionKey] = (sourceRetries[sessionKey] ?? 0) + 1;
      const retrySources: string[] = [];
      const retryMs = await timeIt(async () => {
        retrySources.push(...(await recall(subject, `${sessionKey}-retry`)));
      });
      return { ms: retryMs, sources: retrySources };
    };

    const measureColdWarm = async (
      name: string,
      subjectBase: number,
      requiredSource: string,
    ): Promise<{ coldHybrid: number; warmHybrid: number }> => {
      const cold: number[] = [];
      const warm: number[] = [];
      sourcesUsed[`${name}_cold`] = [];
      sourcesUsed[`${name}_warm`] = [];
      sourceMisses[`${name}_cold`] = 0;
      sourceMisses[`${name}_warm`] = 0;
      await warmup(subjectBase);
      const beforeCold = hybridCalls();
      for (let index = 0; index < samples; index += 1) {
        const attempt = await sample(
          subjectBase + index,
          `${name}-${index}`,
          requiredSource,
        );
        cold.push(attempt.ms);
        if (!attempt.sources.includes(requiredSource)) sourceMisses[`${name}_cold`] += 1;
        sourcesUsed[`${name}_cold`] = [...new Set([...sourcesUsed[`${name}_cold`], ...attempt.sources])];
      }
      const afterCold = hybridCalls();
      for (let index = 0; index < samples; index += 1) {
        const attempt = await sample(
          subjectBase + index,
          `${name}-${index}`,
          requiredSource,
        );
        warm.push(attempt.ms);
        if (!attempt.sources.includes(requiredSource)) sourceMisses[`${name}_warm`] += 1;
        sourcesUsed[`${name}_warm`] = [...new Set([...sourcesUsed[`${name}_warm`], ...attempt.sources])];
      }
      legs.push(leg(`${name}_cold`, cold), leg(`${name}_warm`, warm));
      return { coldHybrid: afterCold - beforeCold, warmHybrid: hybridCalls() - afterCold };
    };

    // Local FTS5: QMD unavailable, so the interactive path falls back to the
    // projection query and local scoring.
    disableQmd();
    await measureColdWarm("recall_fts5", FTS5_SUBJECT_BASE, "local_fts5");

    // QMD: every corpus memory arrives as a primary result, so the leg never
    // underfills and no hybrid top-up may run on it — on the warm path either,
    // where the answer comes from the recall cache.
    stubQmd(ranked, []);
    const qmdDeltas = await measureColdWarm("recall_qmd", QMD_SUBJECT_BASE, "hot_qmd");
    hybridTopUpCalls["recall_qmd_cold"] = qmdDeltas.coldHybrid;
    hybridTopUpCalls["recall_qmd_warm"] = qmdDeltas.warmHybrid;

    // Hybrid: an underfilling primary search forces the pipeline's top-up —
    // one row, below any fetch limit the plan can pick.
    stubQmd(
      ranked.slice(0, RECALL_SEARCH_HYBRID_PRIMARY_RESULTS),
      ranked.slice(0, RECALL_SEARCH_QMD_RESULTS),
    );
    const hybridDeltas = await measureColdWarm(
      "recall_hybrid_topup",
      HYBRID_SUBJECT_BASE,
      "hot_qmd",
    );
    hybridTopUpCalls["recall_hybrid_topup_cold"] = hybridDeltas.coldHybrid;
    hybridTopUpCalls["recall_hybrid_topup_warm"] = hybridDeltas.warmHybrid;

    const client = await qmdClientLegs(dir, samples, RECALL_SEARCH_QMD_RESULTS);
    legs.push(client.cold, client.warm);

    const routerQueries: Record<string, string[]> = {};
    for (const call of harness.routerCalls()) {
      (routerQueries[call.mode] ??= []).push(call.query);
    }

    return {
      legs,
      corpusSize,
      sourcesUsed,
      sourceMisses,
      sourceRetries,
      hybridTopUpCalls,
      routerQueries,
      qmdResultCount: ranked.length,
    };
  } finally {
    // The orchestrator holds sqlite handles and background timers; leaving it
    // open would leak them into whatever process runs this fixture.
    await orchestrator?.destroy();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
