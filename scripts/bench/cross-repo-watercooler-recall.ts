/**
 * Cross-repo watercooler recall bench — live recall against a seeded staging
 * fixture (goal G19).
 *
 * Seeds a staging memory store with watercooler knowledge attributed to
 * adjacent repos (acme/alpha, acme/gamma, acme/delta) in the shared
 * cross-repo namespace, plus per-repo project memories and an isolated
 * alpha-repo canary that must NOT leak. A live agent session bound to
 * acme/beta then asks a question only an adjacent repo's watercooler note
 * answers. The gate:
 *
 *   - the live query surfaces at least one adjacent-repo discovery (the
 *     alpha watercooler note) on every call;
 *   - the isolated alpha project-namespace canary never surfaces;
 *   - p99 recall latency over 50 consecutive calls is under 1 s.
 *
 * "Live" means the real Orchestrator recall pipeline end to end — real
 * storage, real retrieval, real namespace fanout; nothing stubbed.
 *
 * Run from the repo root:
 *   node --conditions=remnic-source --import tsx scripts/bench/cross-repo-watercooler-recall.ts
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "../../packages/remnic-core/src/config.js";
import { Orchestrator } from "../../packages/remnic-core/src/orchestrator.js";
import type { CodingContext } from "../../packages/remnic-core/src/types.js";

const RECALL_BUDGET_MS = 1000;
const TIMED_CALLS = 50;
const WARMUP_CALLS = 2;

const QUERY = "where is the deploy rollback script?";
const SESSION_KEY = "agent:beta-agent:cli:staging";
/** Querying repo — the live agent works here. */
const QUERY_REPO = "origin:acme-beta";
/** Adjacent repos whose watercooler notes seed the shared namespace. */
const ADJACENT_REPOS = ["acme/alpha", "acme/gamma", "acme/delta"] as const;

/** Unique tokens make every assertion a substring check on recall output. */
const TOKENS = {
  alphaWatercooler: "WATERCOOLER-ALPHA-ROLLBACK-4729",
  betaLocal: "BETA-LOCAL-3310",
  alphaIsolated: "ALPHA-ISOLATED-8817",
} as const;

async function seedStagingFixture(orchestrator: Orchestrator): Promise<void> {
  // Watercooler knowledge: written while working in adjacent repos, landing
  // in the shared namespace so any repo's session can discover it.
  const shared = await orchestrator.getStorageForNamespace("shared");
  await shared.writeMemory(
    "fact",
    `Watercooler note learned in repo acme/alpha: the deploy rollback script lives at ` +
      `scripts/ops/rollback.mjs — run it before touching the release branch ` +
      `(token ${TOKENS.alphaWatercooler}).`,
    { source: "staging-seed", confidence: 0.9 },
  );
  await shared.writeMemory(
    "fact",
    `Watercooler note learned in repo acme/gamma: the metrics dashboard pins its API key in ` +
      `vault path gamma/metrics (token WATERCOOLER-GAMMA-METRICS-5518).`,
    { source: "staging-seed", confidence: 0.9 },
  );
  await shared.writeMemory(
    "fact",
    `Watercooler note learned in repo acme/delta: the nightly import job must run after ` +
      `the warehouse vacuum or rows duplicate (token WATERCOOLER-DELTA-IMPORT-6633).`,
    { source: "staging-seed", confidence: 0.9 },
  );

  // Same-repo memory: visible, but it is not the adjacent-repo discovery.
  const betaNs = await orchestrator.getStorageForNamespace("default-project-origin-acme-beta");
  await betaNs.writeMemory(
    "fact",
    `In repo acme/beta the test command is pnpm test (token ${TOKENS.betaLocal}).`,
    { source: "staging-seed", confidence: 0.9 },
  );

  // Isolation canary: alpha's project namespace must never leak into a
  // beta-session recall — proves the discovery comes through the watercooler
  // (shared) namespace, not a namespace-isolation bug.
  const alphaNs = await orchestrator.getStorageForNamespace("default-project-origin-acme-alpha");
  await alphaNs.writeMemory(
    "fact",
    `Isolated alpha-only benchmark number (token ${TOKENS.alphaIsolated}).`,
    { source: "staging-seed", confidence: 0.9 },
  );
}

function percentile(sorted: number[], p: number): number {
  // nearest-rank
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-g19-staging-"));
let failures = 0;
const fail = (msg: string): void => {
  failures += 1;
  console.error(`FAIL  ${msg}`);
};

try {
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    multiGraphMemoryEnabled: false,
    entityGraphEnabled: false,
    timeGraphEnabled: false,
    causalGraphEnabled: false,
    extractionJudgeEnabled: false,
    contradictionDetectionEnabled: false,
    chunkingEnabled: false,
    extractionMinChars: 0,
    extractionMinImportanceLevel: "trivial",
    inlineSourceAttributionEnabled: false,
    namespacesEnabled: true,
  });
  const orchestrator = new Orchestrator(config);

  try {
    // Live staging parity: the gateway initializes the orchestrator once at
    // startup, so per-turn recall never pays the init gate. Seeding before
    // initialize() would measure cold-start behavior instead of the steady
    // state a live agent actually experiences.
    await orchestrator.initialize();
    await seedStagingFixture(orchestrator);
    console.log(
      `staging fixture seeded: ${ADJACENT_REPOS.length} adjacent-repo watercooler notes ` +
        `(${ADJACENT_REPOS.join(", ")}) + beta local + alpha isolation canary`,
    );

    const betaContext: CodingContext = {
      projectId: QUERY_REPO,
      branch: "main",
      rootPath: `/work/${QUERY_REPO}`,
      defaultBranch: "main",
    };
    orchestrator.setCodingContextForSession(SESSION_KEY, betaContext);

    // Warmup: first recall pays init + index build; the gate measures the
    // steady-state path a live agent actually hits per turn.
    for (let i = 0; i < WARMUP_CALLS; i += 1) {
      await orchestrator.recall(QUERY, SESSION_KEY);
    }

    const latencies: number[] = [];
    let discoveries = 0;
    let leaks = 0;
    for (let i = 0; i < TIMED_CALLS; i += 1) {
      const started = performance.now();
      const out = await orchestrator.recall(QUERY, SESSION_KEY);
      latencies.push(performance.now() - started);
      if (out.includes(TOKENS.alphaWatercooler)) discoveries += 1;
      if (out.includes(TOKENS.alphaIsolated)) leaks += 1;
    }

    const sorted = [...latencies].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const p99 = percentile(sorted, 99);
    const max = sorted[sorted.length - 1] ?? 0;
    const mean = latencies.reduce((sum, ms) => sum + ms, 0) / latencies.length;

    console.log(
      `live query "${QUERY}" from session in ${QUERY_REPO}:`,
    );
    console.log(
      `  adjacent-repo discovery (alpha watercooler): ${discoveries}/${TIMED_CALLS} calls`,
    );
    console.log(`  isolation canary leaks: ${leaks}/${TIMED_CALLS} calls`);
    console.log(
      `  recall latency over ${TIMED_CALLS} consecutive calls: ` +
        `p50 ${p50.toFixed(1)}ms  p95 ${p95.toFixed(1)}ms  p99 ${p99.toFixed(1)}ms  ` +
        `max ${max.toFixed(1)}ms  mean ${mean.toFixed(1)}ms`,
    );

    if (discoveries !== TIMED_CALLS) {
      fail(`adjacent-repo discovery missing on ${TIMED_CALLS - discoveries}/${TIMED_CALLS} calls`);
    }
    if (leaks !== 0) {
      fail(`alpha project-namespace canary leaked on ${leaks}/${TIMED_CALLS} calls`);
    }
    if (p99 >= RECALL_BUDGET_MS) {
      fail(`p99 ${p99.toFixed(1)}ms crossed the ${RECALL_BUDGET_MS}ms recall budget`);
    }

    if (failures === 0) {
      console.log(
        `PASS  live cross-repo watercooler recall: adjacent-repo discovery on every call, ` +
          `p99 ${p99.toFixed(1)}ms < ${RECALL_BUDGET_MS}ms over ${TIMED_CALLS} consecutive calls`,
      );
    } else {
      console.error(`${failures} gate(s) failed`);
      process.exitCode = 1;
    }
  } finally {
    await orchestrator.destroy();
  }
} finally {
  await rm(memoryDir, { recursive: true, force: true });
}
