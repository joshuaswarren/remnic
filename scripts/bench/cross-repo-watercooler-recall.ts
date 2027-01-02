/**
 * Cross-repo watercooler recall bench — live recall through the shared access
 * operation against a seeded staging fixture (goal G19).
 *
 * The fixture seeds one watercooler note per adjacent repo (`acme/alpha`,
 * `acme/gamma`, `acme/delta`) into that repo's own project namespace, plus a
 * beta-local memory and an isolation canary in a project namespace the caller
 * may not read. A session bound to acme/beta then asks a question the adjacent
 * repos' watercooler notes answer — through the same `recall` operation the
 * MCP and HTTP gateways dispatch, with the deployment flag
 * `watercoolerRecallEnabled` on, exactly as a live agent recall runs. The gate:
 *
 *   - every call surfaces a watercooler pattern naming at least one adjacent
 *     repo (`member.project`), and the response carries that source repo
 *     identity with each surfaced record;
 *   - the unreadable-namespace canary never surfaces — not in the recall and
 *     not in the discovery;
 *   - p95 latency of the whole operation over 100 consecutive calls is under 1 s.
 *
 * "Live" means the real Orchestrator + EngramAccessService + operation
 * dispatch end to end — real storage, real retrieval, real namespace fanout,
 * real project-key derivation; nothing stubbed.
 *
 * Run from the repo root:
 *   node --conditions=remnic-source --import tsx scripts/bench/cross-repo-watercooler-recall.ts
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getOperation } from "../../packages/remnic-core/src/access-boundary.js";
import "../../packages/remnic-core/src/access-operations.js";
import { EngramAccessService } from "../../packages/remnic-core/src/access-service.js";
import { parseConfig } from "../../packages/remnic-core/src/config.js";
import { Orchestrator } from "../../packages/remnic-core/src/orchestrator.js";
import type { CodingContext } from "../../packages/remnic-core/src/types.js";
import { watercoolerProjectKey } from "../../packages/remnic-core/src/watercooler-recall.js";

const RECALL_BUDGET_MS = 1000;
const TIMED_CALLS = 100;
const WARMUP_CALLS = 2;
const PRINCIPAL = "agent-beta";

const QUERY = "where is the deploy rollback script?";
const SESSION_KEY = "agent:beta-agent:cli:staging";
const QUERY_REPO = "acme/beta";

/** Project namespaces: how the namespace policy resolver names a repo's space. */
const NS = {
  alpha: "default-project-origin-acme-alpha",
  gamma: "default-project-origin-acme-gamma",
  delta: "default-project-origin-acme-delta",
  beta: "default-project-origin-acme-beta",
  secret: "default-project-origin-acme-secret",
} as const;
/** The project keys watercooler discovery derives from those namespaces. */
const projectKeyOf = (namespace: string): string => {
  const key = watercoolerProjectKey(namespace);
  if (key === null) throw new Error(`not a project namespace: ${namespace}`);
  return key;
};
const ADJACENT_PROJECTS = [NS.alpha, NS.gamma, NS.delta].map(projectKeyOf);

/** Unique tokens make every assertion a substring check on the response. */
const TOKENS = {
  alphaWatercooler: "WATERCOOLER-ALPHA-ROLLBACK-4729",
  gammaWatercooler: "WATERCOOLER-GAMMA-ROLLBACK-5518",
  deltaWatercooler: "WATERCOOLER-DELTA-ROLLBACK-6633",
  betaLocal: "BETA-LOCAL-3310",
  isolatedCanary: "ISOLATED-CANARY-8817",
} as const;

/**
 * The rollback lesson, phrased nearly alike in every adjacent repo. The
 * discovery groups memories that say nearly the same thing in several
 * projects (three or more shared terms over half of the smaller text), so a
 * near-identical seed is what a watercooler pattern actually looks like.
 */
function rollbackNote(repo: string, token: string): string {
  return (
    `Watercooler note learned in repo ${repo}: the deploy rollback script lives at ` +
    `scripts/ops/rollback.mjs — run it before touching the release branch ` +
    `(token ${token}).`
  );
}

async function seedStagingFixture(orchestrator: Orchestrator): Promise<void> {
  // Watercooler knowledge: each note sits in the repo's own project
  // namespace, where the operator who learned it wrote it. Discovery reads
  // them across projects with scope: "all"; they never merge into the caller.
  const write = async (namespace: string, content: string): Promise<void> => {
    const storage = await orchestrator.getStorageForNamespace(namespace);
    await storage.writeMemory("fact", content, { source: "staging-seed", confidence: 0.9 });
  };
  await write(NS.alpha, rollbackNote("acme/alpha", TOKENS.alphaWatercooler));
  await write(NS.gamma, rollbackNote("acme/gamma", TOKENS.gammaWatercooler));
  await write(NS.delta, rollbackNote("acme/delta", TOKENS.deltaWatercooler));

  // Same-repo memory: visible to the recall, but it is not the discovery.
  await write(NS.beta, `In repo acme/beta the test command is pnpm test (token ${TOKENS.betaLocal}).`);

  // Isolation canary: same rollback phrasing in a project namespace the
  // caller may not read. Matching the pattern is what makes the canary bite:
  // an unrelated text would be discarded by the discovery grouping even if an
  // authorization regression leaked it, so the gate could stay green over a
  // broken read scope. The alpha/gamma/delta notes are the retrievability
  // control — the same text surfaces from readable namespaces, so its absence
  // from the secret one can only mean the read scope held.
  await write(NS.secret, rollbackNote("acme/secret", TOKENS.isolatedCanary));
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
    memoryDir,
    workspaceDir: memoryDir,
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    recallPlannerEnabled: false,
    sharedContextEnabled: false,
    recallBudgetChars: 4000,
    namespacesEnabled: true,
    namespaceCatalogEnabled: true,
    // Project namespaces are dynamic, so reads across them need explicit
    // policies — the deployment shape the watercooler already sanctions. The
    // secret namespace intentionally gets none: the caller may never read it.
    namespacePolicies: [NS.alpha, NS.gamma, NS.delta, NS.beta, "default"].map((name) => ({
      name,
      readPrincipals: [PRINCIPAL],
      writePrincipals: [PRINCIPAL],
    })),
    // The wired deployment shape (G19): discovery runs on every agent recall,
    // so a plain query — no per-call opt-in — surfaces adjacent repos.
    watercoolerRecallEnabled: true,
    // The search backend the staging harness runs: offline, embedded.
    searchBackend: "orama",
    entityGraphEnabled: false,
    timeGraphEnabled: false,
    causalGraphEnabled: false,
    extractionJudgeEnabled: false,
    contradictionDetectionEnabled: false,
    chunkingEnabled: false,
    extractionMinChars: 0,
    extractionMinImportanceLevel: "trivial",
    inlineSourceAttributionEnabled: false,
  });
  // Live staging parity: seed on one boot, then restart onto the seeded
  // corpus — the boot-time namespace discovery is cached per startup epoch,
  // so a sync ordered after seeding on the same boot scans the pre-seed
  // namespace list. The second boot discovers the namespaces the way the
  // standalone gateway does at startup, which is exactly the warm-up shape a
  // live agent recall hits per turn.
  const seeding = new Orchestrator(config);
  await seeding.initialize();
  await seedStagingFixture(seeding);
  await seeding.destroy();
  console.log(
    `staging fixture seeded: ${ADJACENT_PROJECTS.length} adjacent-repo watercooler notes ` +
      `(acme/alpha, acme/gamma, acme/delta) + beta local + unreadable isolation canary`,
  );

  const orchestrator = new Orchestrator(config);

  try {
    await orchestrator.initialize();
    await orchestrator.deferredReady;
    const synced = await orchestrator.startupSearchSync(new AbortController().signal);
    if (synced !== true) {
      fail("startupSearchSync did not complete; the corpus may not be indexed");
    }

    const betaContext: CodingContext = {
      projectId: QUERY_REPO,
      branch: "main",
      rootPath: `/work/${QUERY_REPO}`,
      defaultBranch: "main",
    };
    orchestrator.setCodingContextForSession(SESSION_KEY, betaContext);

    const service = new EngramAccessService(orchestrator);
    const operation = getOperation("recall");
    assert.ok(operation, "the recall operation is registered");

    interface LiveRecall {
      context: string;
      results: { path: string; content?: string; preview: string }[];
      watercooler?: {
        unavailable?: string;
        patterns: { projects: string[]; members: { project: string; snippet: string }[] }[];
      };
    }

    interface OperationPayload {
      result: LiveRecall;
    }

    /** One live agent recall: the exact dispatch the MCP and HTTP gateways run. */
    const liveRecall = async (): Promise<LiveRecall> => {
      const outcome = await operation.run(
        { query: QUERY, sessionKey: SESSION_KEY, mode: "full" },
        { service, authenticatedPrincipal: PRINCIPAL },
      );
      // SAFETY: the recall operation is registered to resolve to `{ result }`
      // holding the recall response — the access-boundary contract, no
      // validation available at a one-off cast.
      const payload = outcome as OperationPayload;
      return payload.result;
    };

    // Warmup: first recall pays init + index build; the gate measures the
    // steady-state path a live agent actually hits per turn.
    for (let i = 0; i < WARMUP_CALLS; i += 1) {
      await liveRecall();
    }

    const latencies: number[] = [];
    let discoveries = 0;
    let slugs = 0;
    let leaks = 0;
    const surfacedProjects = new Set<string>();
    for (let i = 0; i < TIMED_CALLS; i += 1) {
      const started = performance.now();
      const out = await liveRecall();
      latencies.push(performance.now() - started);

      const patterns = out.watercooler?.patterns ?? [];
      const allMembers = patterns.flatMap((pattern) => pattern.members);
      const adjacentMembers = allMembers.filter((member) => ADJACENT_PROJECTS.includes(member.project));
      for (const member of adjacentMembers) surfacedProjects.add(member.project);
      if (adjacentMembers.length > 0 && out.watercooler?.unavailable === undefined) discoveries += 1;
      // Validate every surfaced member before the adjacent filter: a member
      // whose key went missing is dropped by the filter, so checking only the
      // survivors could never fail. The payload is untrusted live output, so
      // the constructor check skips a non-string key instead of crashing.
      if (
        adjacentMembers.length > 0 &&
        allMembers.every((member) => member.project?.constructor === String && member.project.length > 0)
      ) {
        slugs += 1;
      }

      const body = JSON.stringify(out);
      if (body.includes(TOKENS.isolatedCanary)) leaks += 1;
    }

    const sorted = [...latencies].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const p99 = percentile(sorted, 99);
    const max = sorted[sorted.length - 1] ?? 0;
    const mean = latencies.reduce((sum, ms) => sum + ms, 0) / latencies.length;

    console.log(
      `live query "${QUERY}" from session in ${QUERY_REPO}, through the shared recall operation:`,
    );
    console.log(
      `  adjacent-repo discovery (watercooler pattern, other project's member): ${discoveries}/${TIMED_CALLS} calls`,
    );
    console.log(`  calls whose every surfaced record carried its source repo key: ${slugs}/${TIMED_CALLS} calls`);
    console.log(`  distinct adjacent projects surfaced: ${[...surfacedProjects].sort().join(", ") || "(none)"}`);
    console.log(`  unreadable-namespace canary leaks: ${leaks}/${TIMED_CALLS} calls`);
    console.log(
      `  operation latency over ${TIMED_CALLS} consecutive calls: ` +
        `p50 ${p50.toFixed(1)}ms  p95 ${p95.toFixed(1)}ms  p99 ${p99.toFixed(1)}ms  ` +
        `max ${max.toFixed(1)}ms  mean ${mean.toFixed(1)}ms`,
    );

    if (discoveries !== TIMED_CALLS) {
      fail(`adjacent-repo watercooler discovery missing on ${TIMED_CALLS - discoveries}/${TIMED_CALLS} calls`);
    }
    if (slugs !== TIMED_CALLS) {
      fail(`a surfaced record missed its source repo key on ${TIMED_CALLS - slugs}/${TIMED_CALLS} calls`);
    }
    if (leaks !== 0) {
      fail(`unreadable-namespace canary leaked on ${leaks}/${TIMED_CALLS} calls`);
    }
    if (p95 >= RECALL_BUDGET_MS) {
      fail(`p95 ${p95.toFixed(1)}ms crossed the ${RECALL_BUDGET_MS}ms recall budget`);
    }

    if (failures === 0) {
      console.log(
        `PASS  live cross-repo watercooler recall: adjacent-repo discovery on every call through the shared ` +
          `operation, p95 ${p95.toFixed(1)}ms < ${RECALL_BUDGET_MS}ms over ${TIMED_CALLS} consecutive calls`,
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
