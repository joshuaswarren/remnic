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
 * - FTS5 leg: the real projection query plus local scoring, end to end
 *   through `EngramAccessService.recall` with QMD unavailable.
 * - QMD leg: our own request build, response parse, admission and render on
 *   top of a stubbed QMD transport. QMD's own latency is external and is not
 *   in the budget; a stub that answers instantly isolates the part we own.
 * - Hybrid leg: the same path with an underfilling primary search, so the
 *   pipeline runs its hybrid top-up and merge.
 * - QMD client leg: `QmdClient.search` against a fake daemon session, which
 *   keeps the real MCP result parse and the QMD search cache in the timings.
 *
 * Every leg is deterministic: fixed corpus text, fixed query, fixed sample
 * count, and fresh session keys so no leg inherits another leg's session
 * cache. The report carries the sources each leg actually used and the number
 * of hybrid top-ups, so a gate can refuse a leg that silently stopped
 * exercising the path it claims to measure.
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { EngramAccessService } from "../access-service.js";
import { parseConfig } from "../config.js";
import { rebuildMemoryProjection } from "../maintenance/rebuild-memory-projection.js";
import { Orchestrator } from "../orchestrator.js";
import { QmdClient } from "../qmd.js";
import type { MemoryFile, QmdSearchResult } from "../types.js";

/** The recall budget every leg is gated on (Joshua #15458/#15509). */
export const RECALL_SEARCH_LATENCY_BUDGET_MS = 1000;

/** Samples per leg; the gate reads the median so one GC pause is not a failure. */
export const RECALL_SEARCH_LATENCY_SAMPLES = 5;

/** Seeded memories per harness. Big enough that a full-corpus scan is visible. */
export const RECALL_SEARCH_CORPUS_SIZE = 200;

/** Results the stubbed QMD transport answers with on the primary search. */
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
const HYBRID_SUBJECT_BASE = 40;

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
  /** Sources each leg's recall reported, keyed by leg name. */
  sourcesUsed: Record<string, string[]>;
  /** Hybrid top-up calls each leg made, keyed by leg name. */
  hybridTopUpCalls: Record<string, number>;
  /** Paths the stubbed QMD transport answered with, so a gate can see the volume. */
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
    score: Math.max(0.1, 0.95 - rank * 0.01),
    snippet: memory.content.slice(0, 200).replace(/\n/g, " "),
    transport: "daemon",
  };
}

async function timeIt<T>(fn: () => Promise<T>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

function leg(name: string, ms: number[]): SearchLatencyLeg {
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    name,
    samples: ms.length,
    minMs: sorted[0] ?? 0,
    medianMs: sorted[Math.floor(sorted.length / 2)] ?? 0,
    maxMs: sorted[sorted.length - 1] ?? 0,
  };
}

interface Harness {
  orchestrator: Orchestrator;
  service: EngramAccessService;
  memories: MemoryFile[];
  hybridCalls: () => number;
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
  await orchestrator.initialize();
  for (let index = 0; index < corpusSize; index += 1) {
    await orchestrator.storage.writeMemory("fact", corpusContent(index), {
      source: "recall-search-latency-fixture",
    });
  }
  await rebuildMemoryProjection({
    memoryDir,
    storage: orchestrator.storage,
    dryRun: false,
  });
  const memories = await orchestrator.storage.readAllMemories();

  let hybridCalls = 0;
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
      if (options.mode === "hybrid") {
        hybridCalls += 1;
        return hybrid;
      }
      return primary;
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
    stubQmd,
    disableQmd,
  };
}

/** An MCP `query` tool result shaped like the daemon's, for the client leg. */
function mcpPayload(count: number): { content: { type: string; text: string }[] } {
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
  // SAFETY: the leg drives the daemon path with no real qmd process. `search()`
  // reads only these private members for availability and transport, and a
  // stdio daemon session answers exactly isActive/isLoading/callTool, so the
  // fake below is the whole contract this fixture needs.
  const internals = client as unknown as {
    available: boolean;
    daemonAvailable: boolean;
    daemonSession: { isActive(): boolean; isLoading(): boolean; callTool(): Promise<unknown> };
  };
  internals.available = true;
  internals.daemonAvailable = true;
  internals.daemonSession = {
    isActive: () => true,
    isLoading: () => false,
    callTool: async () => mcpPayload(results),
  };

  const cold: number[] = [];
  const warm: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    // A distinct query per sample keeps the cold leg off the QMD search cache.
    const query = `${recallQuery(index)} sample ${index}`;
    cold.push(await timeIt(() => client.search(query)));
    warm.push(await timeIt(() => client.search(query)));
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
  const hybridTopUpCalls: Record<string, number> = {};
  let orchestrator: Orchestrator | undefined;
  try {
    const harness = await makeHarness(path.join(dir, "memory"), corpusSize);
    orchestrator = harness.orchestrator;
    const { service, memories, stubQmd, disableQmd } = harness;
    const ranked = memories.map((memory, rank) => qmdResultFor(memory, rank));

    // `interactiveRecall` selects the interactive path, which is the one that
    // runs the FTS5 projection query; without it recall takes the full pipeline
    // and can answer from a recent scan instead.
    //
    // Every cold sample asks about a different seeded subject. The access layer
    // caches recall answers by request fingerprint, so one shared query lets
    // every sample after the first be answered from a cache — which measured
    // the cache, not the search path, and hid a hybrid leg that never ran.
    const recall = async (subject: number, sessionKey: string) => {
      const response = await service.recall({
        query: recallQuery(subject),
        sessionKey,
        interactiveRecall: true,
      });
      return response.sourcesUsed ?? [];
    };

    const measureColdWarm = async (name: string, subjectBase: number): Promise<void> => {
      const cold: number[] = [];
      const warm: number[] = [];
      for (let index = 0; index < samples; index += 1) {
        const sessionKey = `${name}-${index}`;
        const subject = subjectBase + index;
        const coldSources: string[] = [];
        cold.push(await timeIt(async () => { coldSources.push(...(await recall(subject, sessionKey))); }));
        const warmSources: string[] = [];
        warm.push(await timeIt(async () => { warmSources.push(...(await recall(subject, sessionKey))); }));
        sourcesUsed[`${name}_cold`] = coldSources;
        sourcesUsed[`${name}_warm`] = warmSources;
      }
      legs.push(leg(`${name}_cold`, cold), leg(`${name}_warm`, warm));
    };

    // Local FTS5: QMD unavailable, so the interactive path falls back to the
    // projection query and local scoring.
    disableQmd();
    await measureColdWarm("recall_fts5", FTS5_SUBJECT_BASE);

    // QMD: a full primary answer, so no hybrid top-up runs.
    stubQmd(ranked.slice(0, RECALL_SEARCH_QMD_RESULTS), []);
    const beforeQmd = harness.hybridCalls();
    await measureColdWarm("recall_qmd", QMD_SUBJECT_BASE);
    hybridTopUpCalls["recall_qmd_cold"] = harness.hybridCalls() - beforeQmd;

    // Hybrid: an underfilling primary search forces the pipeline's top-up.
    const beforeHybrid = harness.hybridCalls();
    stubQmd(
      ranked.slice(0, RECALL_SEARCH_HYBRID_PRIMARY_RESULTS),
      ranked.slice(0, RECALL_SEARCH_QMD_RESULTS),
    );
    await measureColdWarm("recall_hybrid_topup", HYBRID_SUBJECT_BASE);
    hybridTopUpCalls["recall_hybrid_topup_cold"] = harness.hybridCalls() - beforeHybrid;

    const client = await qmdClientLegs(dir, samples, RECALL_SEARCH_QMD_RESULTS);
    legs.push(client.cold, client.warm);

    return {
      legs,
      corpusSize,
      sourcesUsed,
      hybridTopUpCalls,
      qmdResultCount: RECALL_SEARCH_QMD_RESULTS,
    };
  } finally {
    // The orchestrator holds sqlite handles and background timers; leaving it
    // open would leak them into whatever process runs this fixture.
    await orchestrator?.destroy();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
