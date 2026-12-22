/**
 * recall-latency-fixture.ts — benchmark fixture for the QMD index-health
 * probe (#3895) and the standing-TOC freeze (#3896).
 *
 * It measures four things and hands back plain numbers so both the
 * regression suite and `scripts/bench/recall-latency.ts` read the same legs:
 *
 *  - the sessionless QMD probe against a real sqlite index shaped like
 *    upstream qmd's (the legs a recall walks: documents_fts scan + MATCH,
 *    content_vectors scan);
 *  - sessionless recall (no session key) cold and warm;
 *  - sessioned recall cold and warm, so the freeze's second-turn win is
 *    visible next to the first-turn build;
 *  - namespaced recall on the default namespace and on the `generalist`
 *    namespace, which must stay in parity.
 *
 * The inner recall is stubbed: `recallInternal` returns a fixed tail, so
 * these numbers bound the coordinator's own path (capability resolution,
 * deadlines, standing-block build/render, freeze lookup) and NOT the search
 * engine. That is the surface #3896 optimised and the surface a >1 s
 * regression would show up on first.
 *
 * Test-support only (lives under src/testing/, never bundled, never exported).
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "../config.js";
import { readQmdIndexMetrics, type QmdIndexMetrics } from "../operator-doctor-qmd-index.js";
import { RecallEntryCoordinator, type RecallEntryDeps } from "../orchestration/recall-entry.js";
import type { RecallResultFormatter } from "../orchestration/recall-result-formatter.js";
import type { ProfilingCollector } from "../profiling.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile, PluginConfig } from "../types.js";

/** The recall budget every leg is gated on (Joshua #15458/#15509). */
export const RECALL_LATENCY_BUDGET_MS = 1000;

/** Samples per leg; the gate reads the median so one GC pause is not a failure. */
export const RECALL_LATENCY_SAMPLES = 3;

export interface LatencyLeg {
  name: string;
  samples: number;
  minMs: number;
  medianMs: number;
  maxMs: number;
}

export interface RecallLatencyReport {
  legs: LatencyLeg[];
  qmd: QmdIndexMetrics;
  corpusSize: number;
  documents: number;
  /** Corpus reads the standing block paid for, per leg group. */
  standingReads: {
    sessionlessWarm: number;
    sessionedWarm: number;
    namespaced: number;
    /** Warm turns on a corpus that overflows standingBlockMaxChars. */
    overflow: number;
  };
}

export interface RecallLatencyOptions {
  corpusSize?: number;
  documents?: number;
  samples?: number;
}

const TAIL = "@@TAIL";

function memory(index: number, pinned: boolean): MemoryFile {
  return {
    path: `/mem/m${index}.md`,
    content: `# memory ${index}\n\nSynthetic corpus entry ${index} for the latency fixture.\n`,
    // SAFETY: every declared field is a real MemoryFrontmatter member except
    // `pinned`, which memoriesToStandingEntries reads through its own loose
    // StandingMemorySource frontmatter shape — the cast only admits that key.
    frontmatter: {
      id: `m${index}`,
      category: "fact",
      origin: "user",
      status: "active",
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-01-01T00:00:00.000Z",
      source: "test",
      confidence: 1,
      confidenceTier: "explicit",
      tags: [],
      pinned,
    } as MemoryFile["frontmatter"],
  };
}

/**
 * A corpus big enough that a standing-block regression is measurable. Pinned
 * entries are 1-in-50 so the pinned lines fit the fixture's raised
 * `standingBlockMaxChars`; a corpus whose pinned lines alone overflow the
 * budget renders nothing at all (see the overflow leg).
 */
export function makeCorpus(size: number, pinEvery = 50): MemoryFile[] {
  const corpus: MemoryFile[] = [];
  for (let i = 0; i < size; i += 1) {
    corpus.push(memory(i, pinEvery > 0 && i % pinEvery === 0));
  }
  return corpus;
}

/** Build a sqlite file shaped like upstream qmd's index (store.ts). */
function seedQmdIndex(dbPath: string, documents: number): void {
  const db = openBetterSqlite3(dbPath);
  try {
    db.exec(`
      CREATE TABLE documents (
        id INTEGER PRIMARY KEY,
        collection TEXT,
        path TEXT,
        hash TEXT,
        title TEXT,
        active INTEGER DEFAULT 1
      );
      CREATE TABLE content (hash TEXT PRIMARY KEY, doc TEXT);
      CREATE TABLE content_vectors (hash TEXT, seq INTEGER, embedding BLOB);
      CREATE VIRTUAL TABLE documents_fts USING fts5(filepath, title, body);
    `);
    const insertDoc = db.prepare(
      "INSERT INTO documents (collection, path, hash, title, active) VALUES (?, ?, ?, ?, ?)",
    );
    const insertFts = db.prepare(
      "INSERT INTO documents_fts (rowid, filepath, title, body) VALUES (?, ?, ?, ?)",
    );
    const insertVec = db.prepare(
      "INSERT INTO content_vectors (hash, seq, embedding) VALUES (?, ?, ?)",
    );
    const insertContent = db.prepare("INSERT INTO content (hash, doc) VALUES (?, ?)");
    // One transaction: thousands of autocommits would dominate the fixture.
    const seed = db.transaction(() => {
      for (let i = 0; i < documents; i += 1) {
        const hash = `hash${i}`;
        insertDoc.run("notes", `notes/doc${i}.md`, hash, `document ${i} title`, 1);
        insertFts.run(i + 1, `notes/doc${i}.md`, `document ${i} title`, `body of document ${i}`);
        insertVec.run(hash, 0, Buffer.alloc(16, i % 256));
        insertContent.run(hash, `body of document ${i}`);
      }
    });
    seed();
  } finally {
    db.close();
  }
}

interface Harness {
  coordinator: RecallEntryCoordinator;
  reads: () => number;
}

export function makeCoordinator(config: PluginConfig, corpus: MemoryFile[]): Harness {
  let reads = 0;
  let tail = 0;
  const deps = {
    appendRecallSection: () => true,
    config,
    enqueueDirectAnswerObservation: () => undefined,
    evalShadowWriteChain: Promise.resolve(),
    extractMemoryIdsFromResults: () => [],
    // SAFETY: recall() never touches the formatter; publishRecallResults is
    // the only consumer and this fixture never calls it.
    recallResultFormatter: {} as RecallResultFormatter,
    initPromise: null,
    lastRecallFailureAtMs: 0,
    lastRecallFailureLogAtMs: 0,
    logRecallFailure: () => undefined,
    // SAFETY: the profiler is only read on the recall-failure path
    // (endTrace); this fixture's recallInternal never rejects.
    profiler: Object.assign({} as ProfilingCollector, { endTrace: () => undefined }),
    recallInternal: async () => {
      tail += 1;
      return `${TAIL}${tail}@@`;
    },
    // SAFETY: the standing-block path only calls isSecureStoreUnlocked and
    // readAllMemories on storage; every other StorageManager member is
    // unreachable from recall() in this fixture.
    storage: Object.assign({} as StorageManager, {
      isSecureStoreUnlocked: () => true,
      readAllMemories: async () => {
        reads += 1;
        return corpus;
      },
    }),
    suppressedRecallFailures: 0,
    trackRecallBackgroundWrite: () => undefined,
  } satisfies RecallEntryDeps;
  return { coordinator: new RecallEntryCoordinator(deps), reads: () => reads };
}

async function timeIt(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

function leg(name: string, ms: number[]): LatencyLeg {
  const sorted = [...ms].sort((a, b) => a - b);
  return {
    name,
    samples: ms.length,
    minMs: sorted[0] ?? 0,
    medianMs: sorted[Math.floor(sorted.length / 2)] ?? 0,
    maxMs: sorted[sorted.length - 1] ?? 0,
  };
}

export async function runRecallLatencyFixture(
  options: RecallLatencyOptions = {},
): Promise<RecallLatencyReport> {
  const {
    corpusSize = 500,
    documents = 2000,
    samples = RECALL_LATENCY_SAMPLES,
  } = options;

  const dir = await mkdtemp(path.join(os.tmpdir(), "recall-latency-"));
  try {
    const dbPath = path.join(dir, "index.sqlite");
    seedQmdIndex(dbPath, documents);

    const probeMs: number[] = [];
    let qmd: QmdIndexMetrics | undefined;
    for (let i = 0; i < samples; i += 1) {
      let metrics: QmdIndexMetrics | undefined;
      probeMs.push(
        await timeIt(async () => {
          metrics = await readQmdIndexMetrics(dbPath);
        }),
      );
      qmd = metrics;
    }
    if (qmd === undefined) throw new Error("no probe sample ran");

    const corpus = makeCorpus(corpusSize);
    // Raised budget so this corpus actually renders a standing block; the
    // default 2048-char budget overflows on it and is measured separately.
    const standing = parseConfig({ recallStandingBlock: true, standingBlockMaxChars: 8192 });
    const overflowing = parseConfig({ recallStandingBlock: true });
    const namespaced = parseConfig({
      recallStandingBlock: true,
      namespacesEnabled: true,
      defaultNamespace: "generalist",
    });

    const sessionlessCold: number[] = [];
    const sessionlessWarm: number[] = [];
    const sessionedCold: number[] = [];
    const sessionedWarm: number[] = [];
    let sessionlessWarmReads = 0;
    let sessionedWarmReads = 0;

    for (let i = 0; i < samples; i += 1) {
      const sessionless = makeCoordinator(standing, corpus);
      sessionlessCold.push(await timeIt(() => sessionless.coordinator.recall("cold", undefined)));
      const beforeSessionless = sessionless.reads();
      sessionlessWarm.push(await timeIt(() => sessionless.coordinator.recall("warm", undefined)));
      sessionlessWarmReads += sessionless.reads() - beforeSessionless;

      const sessioned = makeCoordinator(standing, corpus);
      sessionedCold.push(await timeIt(() => sessioned.coordinator.recall("cold", "bench-session")));
      const beforeSessioned = sessioned.reads();
      sessionedWarm.push(await timeIt(() => sessioned.coordinator.recall("warm", "bench-session")));
      sessionedWarmReads += sessioned.reads() - beforeSessioned;
    }

    // Budget-overflow cliff: an all-pinned corpus against the default
    // standingBlockMaxChars throws StandingBlockBudgetError, the render comes
    // back empty, an empty render never freezes, so every turn pays the full
    // corpus scan. The leg keeps that cliff inside the 1 s budget.
    const overflowCorpus = makeCorpus(corpusSize, 1);
    const overflowWarm: number[] = [];
    let overflowReads = 0;
    for (let i = 0; i < samples; i += 1) {
      const harness = makeCoordinator(overflowing, overflowCorpus);
      await timeIt(() => harness.coordinator.recall("cold", "bench-session"));
      const before = harness.reads();
      overflowWarm.push(await timeIt(() => harness.coordinator.recall("warm", "bench-session")));
      overflowReads += harness.reads() - before;
    }

    const namespaceDefault: number[] = [];
    const namespaceGeneralist: number[] = [];
    let namespacedReads = 0;
    for (let i = 0; i < samples; i += 1) {
      const harness = makeCoordinator(namespaced, corpus);
      namespaceDefault.push(
        await timeIt(() =>
          harness.coordinator.recall("ns", "bench-session", {
            principalOverride: "generalist",
          }),
        ),
      );
      namespaceGeneralist.push(
        await timeIt(() =>
          harness.coordinator.recall("ns", "bench-session", {
            principalOverride: "generalist",
            namespace: "generalist",
          }),
        ),
      );
      namespacedReads += harness.reads();
    }

    return {
      legs: [
        leg("qmd_probe_sessionless", probeMs),
        leg("recall_sessionless_cold", sessionlessCold),
        leg("recall_sessionless_warm", sessionlessWarm),
        leg("recall_sessioned_cold", sessionedCold),
        leg("recall_sessioned_warm", sessionedWarm),
        leg("recall_namespace_default", namespaceDefault),
        leg("recall_namespace_generalist", namespaceGeneralist),
        leg("recall_standing_overflow_warm", overflowWarm),
      ],
      qmd,
      corpusSize,
      documents,
      standingReads: {
        sessionlessWarm: sessionlessWarmReads,
        sessionedWarm: sessionedWarmReads,
        namespaced: namespacedReads,
        overflow: overflowReads,
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
