#!/usr/bin/env node
/**
 * Cross-repo watercooler staging harness (G19, for the G27 feature).
 *
 * Boots an ephemeral staging Remnic — namespaces on, embedded orama search —
 * seeds a home repo and three adjacent repos over HTTP, runs a fuzzy
 * watercooler recall from the home repo, checks every reported pattern against
 * the adjacent repos' own stores, and logs the recall latency.
 *
 *   npm run verify:watercooler-staging
 *
 * Exit 1 with every failed check: a missing or unavailable watercooler, fewer
 * than three adjacent repos seen, an unverified member, no verified pattern
 * spanning all adjacent repos, a `watercooler` field on a recall that did not
 * ask for one, or a warm recall whose p50 reaches 1 s.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EngramAccessHttpServer, EngramAccessService, Orchestrator, parseConfig } from "@remnic/core";

/** The warm recall's p50 must stay under this. */
export const LATENCY_BUDGET_MS = 1000;
/** Measured recalls after one unmeasured warm-up. */
const LATENCY_SAMPLES = 5;
/** The watercooler's own floor: fewer shared terms than this is not a pattern. */
const MIN_SHARED_TERMS = 3;
/** The one principal every staged repo admits; the staging token acts as it. */
const PRINCIPAL = "staging-agent";

/**
 * The staged repos. The adjacent repos each hold a paraphrase of one lesson
 * plus unrelated noise; the home repo holds a memory that shares the query's
 * topic word, and a discovery that named it would fail verification.
 */
export const STAGE = Object.freeze({
  home: "project-home",
  adjacent: ["project-checkout", "project-payments", "project-inventory"],
  /** A paraphrase of the lesson: it shares word stems with the lesson seeds and no phrase with any seed. */
  query: "failing webhook deliveries under load",
  seeds: [
    { namespace: "project-home", content: "The webhook signer rejects timestamps older than five minutes" },
    { namespace: "project-checkout", content: "Retry the webhook delivery with exponential backoff and a jitter cap" },
    { namespace: "project-payments", content: "Webhook deliveries are retried using exponential backoff plus jitter" },
    { namespace: "project-inventory", content: "We retry failed webhook deliveries with jittered exponential backoff" },
    { namespace: "project-checkout", content: "The checkout cart TTL is thirty minutes" },
    { namespace: "project-payments", content: "Invoices are archived after seven years" },
    { namespace: "project-inventory", content: "Stock counts run every Sunday night" },
  ],
});

/**
 * Check the watercooler's patterns against what the repos really store.
 * `readMemory(namespace, path)` answers with the stored text of a member, or
 * null when the repo holds no such memory.
 */
export async function verifyDiscoveries(watercooler, { home, readMemory }) {
  // An unavailable watercooler cannot back any claim: verify nothing, not even patterns it lists.
  if (watercooler.unavailable !== undefined) return [];
  const discoveries = [];
  for (const { sharedTerms, projects, touchesThisRecall, members } of watercooler.patterns ?? []) {
    const checked = [];
    for (const member of members) {
      const problems = [];
      if (member.project === home) problems.push("belongs to the home repo");
      const stored = await readMemory(member.namespace, member.path);
      if (stored === null) problems.push("is not stored in its repo");
      else if (sharedTermsIn(sharedTerms, stored) < MIN_SHARED_TERMS) {
        problems.push(`stored text carries fewer than ${MIN_SHARED_TERMS} of the shared terms`);
      }
      // The file name identifies the memory; the absolute path is the operator's temp dir.
      checked.push({ ...member, path: path.basename(member.path), verified: problems.length === 0, problems });
    }
    discoveries.push({
      sharedTerms,
      projects,
      touchesThisRecall,
      members: checked,
      // An empty member list verifies nothing: `every` on [] is vacuously true.
      verified: checked.length > 0 && checked.every((member) => member.verified),
    });
  }
  return discoveries;
}

/** How many of the pattern's terms the stored text carries. Terms are the watercooler's lower-cased word stems. */
function sharedTermsIn(terms, text) {
  const haystack = text.toLowerCase();
  return terms.filter((term) => haystack.includes(term)).length;
}

async function request(baseUrl, token, method, route, body) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route} answered ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

/** Read a member's stored text through the public API: browse its repo, then fetch by id. */
function memoryReader(call) {
  const idsByPath = new Map();
  return async (namespace, memoryPath) => {
    if (!idsByPath.has(namespace)) {
      // shortcut: one browse page per repo, enough for the seeded stage
      const { memories } = await call("GET", `/engram/v1/memories?namespace=${encodeURIComponent(namespace)}`);
      idsByPath.set(namespace, new Map(memories.map((memory) => [memory.path, memory.id])));
    }
    const id = idsByPath.get(namespace).get(memoryPath);
    if (id === undefined) return null;
    const route = `/engram/v1/memories/${encodeURIComponent(id)}?namespace=${encodeURIComponent(namespace)}`;
    const { memory } = await call("GET", route);
    return memory?.content ?? null;
  };
}

export async function runWatercoolerStagingVerification() {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-watercooler-staging-"));
  const repos = [STAGE.home, ...STAGE.adjacent];
  const orchestrator = new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      namespacesEnabled: true,
      namespaceCatalogEnabled: true,
      defaultNamespace: "default",
      sharedNamespace: "shared",
      namespacePolicies: repos.map((name) => ({ name, readPrincipals: [PRINCIPAL], writePrincipals: [PRINCIPAL] })),
      // Embedded search: staging needs no qmd binary and no embedding model.
      searchBackend: "orama",
      qmdEnabled: false,
      qmdDaemonEnabled: false,
    }),
  );
  let server;
  try {
    await orchestrator.initialize();
    await orchestrator.deferredReady;
    const authToken = randomBytes(18).toString("base64url");
    server = new EngramAccessHttpServer({
      service: new EngramAccessService(orchestrator),
      host: "127.0.0.1",
      port: 0,
      authToken,
      principal: PRINCIPAL,
      adminConsoleEnabled: false,
    });
    const { port } = await server.start();
    const call = (method, route, body) => request(`http://127.0.0.1:${port}`, authToken, method, route, body);

    for (const seed of STAGE.seeds) {
      const stored = await call("POST", "/engram/v1/memories", { content: seed.content, namespace: seed.namespace });
      if (stored.status !== "stored") throw new Error(`${seed.namespace}: the memory write answered ${stored.status}`);
    }
    // Fresh writes reach the search index on the server's own schedule (minutes);
    // sync once so the query sees every seed now.
    if (!(await orchestrator.startupSearchSync(new AbortController().signal))) {
      throw new Error("the search index sync did not complete");
    }

    const recall = async (sessionKey, watercooler) => {
      const started = performance.now();
      const args = { query: STAGE.query, namespace: STAGE.home, sessionKey };
      if (watercooler) args.watercooler = true;
      const body = await call("POST", "/engram/v1/recall", args);
      return { body, ms: Math.round(performance.now() - started) };
    };
    const cold = await recall("staging-warm-up", true);
    const warm = [];
    for (let sample = 0; sample < LATENCY_SAMPLES; sample += 1) warm.push((await recall(`staging-sample-${sample}`, true)).ms);
    const plain = (await recall("staging-without-the-flag", false)).body;

    const failures = [];
    const seen = cold.body.watercooler;
    if (seen === undefined) failures.push("the recall answered without a watercooler field");
    if (seen?.unavailable !== undefined) failures.push(`the watercooler could not run: ${seen.unavailable}`);
    const projectsSeen = seen?.projectsSeen ?? 0;
    if (projectsSeen < STAGE.adjacent.length) {
      failures.push(`only ${projectsSeen} of ${STAGE.adjacent.length} adjacent repos had a hit for the query`);
    }
    if (Object.hasOwn(plain, "watercooler")) failures.push("a recall without the flag carried a watercooler field");
    const discoveries = await verifyDiscoveries(seen ?? {}, { home: STAGE.home, readMemory: memoryReader(call) });
    // The span counts verified members only: the watercooler's own projects list is a claim,
    // the members are what the repos really store. A pattern lists at most 4 members, so the
    // stage cannot grow past four adjacent repos without loosening this.
    const spansAllAdjacent = (discovery) =>
      discovery.verified &&
      new Set(discovery.members.filter((member) => member.verified).map((member) => member.namespace)).size
        >= STAGE.adjacent.length;
    if (!discoveries.some(spansAllAdjacent)) {
      failures.push(`no verified pattern spans all ${STAGE.adjacent.length} adjacent repos`);
    }
    for (const discovery of discoveries) {
      for (const member of discovery.members) {
        for (const problem of member.problems) failures.push(`${member.namespace} ${member.path}: ${problem}`);
      }
    }
    const sorted = [...warm].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)];
    if (p50 >= LATENCY_BUDGET_MS) failures.push(`the warm recall p50 of ${p50} ms is not under ${LATENCY_BUDGET_MS} ms`);

    return {
      ok: failures.length === 0,
      repos,
      seededMemories: STAGE.seeds.length,
      query: STAGE.query,
      projectsSeen,
      discoveries,
      latencyMs: { cold: cold.ms, warm, p50 },
      failures,
    };
  } finally {
    await server?.stop();
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

/** Config errors can embed key material picked up from the environment; never print it. */
export const redactKeyMaterial = (text) =>
  text.replace(/((?:openai|localLlm)[A-Za-z]*ApiKey)["'=:\s]+\S+/gi, "$1=[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, "[redacted]");

export function renderReport(report) {
  const { latencyMs } = report;
  const lines = [
    `watercooler staging: seeded ${report.repos.length} repos (home + ${report.repos.length - 1} adjacent) with ${report.seededMemories} memories`,
    `watercooler staging: fuzzy query from ${STAGE.home}: "${report.query}"`,
  ];
  report.discoveries.forEach((discovery, index) => {
    lines.push(
      `watercooler staging: discovery ${index + 1}: ${discovery.projects.join(", ")} — terms ${discovery.sharedTerms.join(", ")} — ${discovery.verified ? "verified" : "UNVERIFIED"}`,
    );
    for (const member of discovery.members) {
      lines.push(`watercooler staging:   ${member.namespace} ${member.score.toFixed(2)} "${member.snippet}"`);
    }
  });
  lines.push(
    `watercooler staging: latency cold ${latencyMs.cold} ms, warm p50 ${latencyMs.p50} ms (max ${Math.max(...latencyMs.warm)} ms) against the ${LATENCY_BUDGET_MS} ms budget`,
    `watercooler staging: ${report.ok ? "PASS" : "FAIL"}`,
  );
  for (const failure of report.failures) lines.push(`  ${failure}`);
  return lines;
}

async function main() {
  const report = await runWatercoolerStagingVerification();
  for (const line of renderReport(report)) console.log(line);
  console.log(`REPORT=${JSON.stringify(report)}`);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`watercooler staging: ${redactKeyMaterial(error.message)}`);
    process.exitCode = 1;
  });
}
