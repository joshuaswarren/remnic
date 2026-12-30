#!/usr/bin/env node
/**
 * Build the concise machine receipt for the live cross-repo watercooler smoke.
 *
 * The staging harness report is deliberately verbose: fifty latency samples,
 * every check, and every discovery. CI needs one small JSON receipt that proves
 * the three G19 facts directly:
 *
 * - a verified discovery came from a repo scope different from the recall's home scope;
 * - a verified dead-end (`know_fail`, labelled "Ruled out") was discovered;
 * - the measured watercooler query latency was below 1,000 ms.
 *
 * Usage: node scripts/live-cross-repo-watercooler-receipt.mjs <report.json> [receipt.json]
 * Prints the receipt as `RECEIPT=<json>` and exits nonzero when any assertion fails.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

export const LIVE_WATERCOOLER_LATENCY_BUDGET_MS = 1000;

const watercoolerMemberSchema = z
  .object({
    project: z.string(),
    namespace: z.string().min(1),
    path: z.string(),
    snippet: z.string(),
    score: z.number(),
    verified: z.boolean(),
  })
  .passthrough();

const watercoolerReportSchema = z
  .object({
    ok: z.boolean(),
    mode: z.enum(["local", "external"]).optional(),
    query: z.string().optional(),
    homeNamespace: z.string().min(1).nullish(),
    seededRepos: z
      .array(
        z
          .object({
            namespace: z.string().min(1).optional(),
          })
          .passthrough()
      )
      .optional(),
    agentQuery: z.object({ ms: z.number() }).passthrough().optional(),
    latencyMs: z.object({ cold: z.number() }).passthrough().optional(),
    discoveries: z
      .array(
        z
          .object({
            members: z.array(watercoolerMemberSchema).optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

function finiteNumber(value) {
  return Number.isFinite(value) ? value : null;
}

function roundedMs(value) {
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

/** Keep only the memory file name. Harness paths are operator-machine absolute paths and must not enter receipts. */
function memoryFileName(memoryPath) {
  if (memoryPath.length === 0) return null;
  return memoryPath.split(/[\\/]/).pop() ?? null;
}

function verifiedMembers(report) {
  return (report.discoveries ?? []).flatMap((discovery, discoveryIndex) =>
    (discovery.members ?? [])
      .filter((member) => member.verified)
      .map((member) => ({ ...member, discoveryIndex }))
  );
}

function receiptMember(member, homeScope) {
  const deadEnd = /\bruled out\b/i.test(member.snippet);
  const verifiedFact = /\bverified fact\b/i.test(member.snippet);
  const record = {
    discoveryIndex: member.discoveryIndex,
    project: member.project,
    scope: member.namespace,
    sourceRepoScope: member.namespace,
    differentRepoScope: homeScope !== null && member.namespace !== homeScope,
    path: memoryFileName(member.path),
    snippet: member.snippet,
    score: member.score,
    verified: true,
    deadEnd,
  };
  if (deadEnd) record.knowledgeKind = "know_fail";
  else if (verifiedFact) record.knowledgeKind = "know_fact";
  return record;
}

/**
 * Return the receipt. `ok` is the conjunction of the explicit assertions, so
 * a missing cross-scope record, a missing dead end, or a latency at/above the
 * budget cannot pass because the broader harness happened to pass.
 */
export function buildLiveCrossRepoWatercoolerReceipt(input, generatedAt = new Date().toISOString()) {
  const report = watercoolerReportSchema.parse(input);
  const seededHomeScope =
    report.seededRepos?.find((repo) => repo.namespace !== undefined)?.namespace ?? null;
  const homeScope = report.homeNamespace ?? seededHomeScope;
  const members = verifiedMembers(report);
  const crossScopeMembers = members.filter((member) => homeScope !== null && member.namespace !== homeScope);
  const discoveredRecords = crossScopeMembers.map((member) => receiptMember(member, homeScope));
  const deadEndRecord = discoveredRecords.find((member) => member.deadEnd) ?? null;
  // Prefer a separate breakthrough/plain adjacent record for crossRepoRecord so the two
  // evidence fields visibly demonstrate two distinct records when the seeded corpus has both.
  const crossRepoRecord = discoveredRecords.find((member) => !member.deadEnd) ?? discoveredRecords[0] ?? null;
  const latencyCandidate = finiteNumber(report.agentQuery?.ms) ?? finiteNumber(report.latencyMs?.cold);
  const queryLatencyMs = roundedMs(latencyCandidate);

  const assertions = {
    reportPassed: report.ok,
    discoveredRecordFromDifferentRepoScope: crossRepoRecord?.differentRepoScope === true,
    deadEndRecordDiscovered: deadEndRecord !== null,
    queryLatencyUnder1000Ms:
      queryLatencyMs !== null && queryLatencyMs >= 0 && queryLatencyMs < LIVE_WATERCOOLER_LATENCY_BUDGET_MS,
  };

  return {
    schemaVersion: 1,
    goal: "G19",
    smoke: "live-cross-repo-watercooler",
    generatedAt,
    ok: Object.values(assertions).every(Boolean),
    mode: report.mode ?? null,
    query: report.query ?? null,
    homeScope,
    queryLatencyMs,
    latencyBudgetMs: LIVE_WATERCOOLER_LATENCY_BUDGET_MS,
    discoveredRecords,
    crossRepoRecord,
    deadEndRecord,
    assertions,
  };
}

function main(argv) {
  const [reportPath, receiptPath] = argv;
  if (!reportPath) {
    console.error("usage: node scripts/live-cross-repo-watercooler-receipt.mjs <report.json> [receipt.json]");
    return 1;
  }
  let receipt;
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    receipt = buildLiveCrossRepoWatercoolerReceipt(report);
  } catch (error) {
    console.error(`cannot build the watercooler receipt: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (receiptPath) {
    mkdirSync(path.dirname(receiptPath), { recursive: true });
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  }
  console.log(`RECEIPT=${JSON.stringify(receipt)}`);
  if (!receipt.ok) {
    const failed = Object.entries(receipt.assertions)
      .filter(([, passed]) => !passed)
      .map(([name]) => name)
      .join(", ");
    console.error(`live cross-repo watercooler receipt assertions failed: ${failed}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
