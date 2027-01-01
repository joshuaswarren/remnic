#!/usr/bin/env bash
# G19 live cross-repo watercooler smoke.
#
# Runs the staging harness (scripts/verify-watercooler-staging.ts), asserts that
# the live query returns at least one verified record from a different repo scope
# and at least one verified dead-end record (`know_fail`) within the 1,000 ms
# latency budget. It also carries the nearest-rank p95 latency over at least 100
# consecutive fuzzy watercooler recalls, and prints a clean JSON receipt to
# stdout (progress logs go to stderr so stdout is strictly JSON).
#
# Usage:
#   ./scripts/live-cross-repo-watercooler.sh [--report <path>] [verify-watercooler-staging flags...]
#
# External staging mode: pass --url, --token, --home-namespace (or set
# REMNIC_STAGING_URL, REMNIC_STAGING_TOKEN, REMNIC_STAGING_HOME_NAMESPACE, and
# optionally REMNIC_STAGING_QUERY).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ ! -x "$ROOT_DIR/node_modules/.bin/tsx" ]]; then
  echo "live-cross-repo-watercooler: tsx is not installed; run pnpm install" >&2
  exit 1
fi

REPORT_PATH=""
TEMP_REPORT=""
HAS_URL=0
HAS_TOKEN=0
HAS_HOME_NS=0
HAS_QUERY=0
PASSTHROUGH_ARGS=()

cleanup() {
  if [[ -n "${TEMP_REPORT:-}" ]]; then
    rm -f "$TEMP_REPORT"
  fi
}
trap cleanup EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --report)
      if [[ $# -lt 2 || -z "$2" || "$2" == --* ]]; then
        echo "live-cross-repo-watercooler: --report needs a path" >&2
        exit 1
      fi
      REPORT_PATH="$2"
      shift 2
      ;;
    --report=*)
      REPORT_PATH="${1#--report=}"
      if [[ -z "$REPORT_PATH" ]]; then
        echo "live-cross-repo-watercooler: --report needs a path" >&2
        exit 1
      fi
      shift
      ;;
    --url)
      HAS_URL=1
      PASSTHROUGH_ARGS+=("$1")
      if [[ $# -ge 2 ]]; then
        PASSTHROUGH_ARGS+=("$2")
        shift 2
      else
        shift
      fi
      ;;
    --url=*)
      HAS_URL=1
      PASSTHROUGH_ARGS+=("--url" "${1#--url=}")
      shift
      ;;
    --token)
      HAS_TOKEN=1
      PASSTHROUGH_ARGS+=("$1")
      if [[ $# -ge 2 ]]; then
        PASSTHROUGH_ARGS+=("$2")
        shift 2
      else
        shift
      fi
      ;;
    --token=*)
      HAS_TOKEN=1
      PASSTHROUGH_ARGS+=("--token" "${1#--token=}")
      shift
      ;;
    --home-namespace)
      HAS_HOME_NS=1
      PASSTHROUGH_ARGS+=("$1")
      if [[ $# -ge 2 ]]; then
        PASSTHROUGH_ARGS+=("$2")
        shift 2
      else
        shift
      fi
      ;;
    --home-namespace=*)
      HAS_HOME_NS=1
      PASSTHROUGH_ARGS+=("--home-namespace" "${1#--home-namespace=}")
      shift
      ;;
    --query)
      HAS_QUERY=1
      PASSTHROUGH_ARGS+=("$1")
      if [[ $# -ge 2 ]]; then
        PASSTHROUGH_ARGS+=("$2")
        shift 2
      else
        shift
      fi
      ;;
    --query=*)
      HAS_QUERY=1
      PASSTHROUGH_ARGS+=("--query" "${1#--query=}")
      shift
      ;;
    *)
      PASSTHROUGH_ARGS+=("$1")
      shift
      ;;
  esac
done

# Support env-configured external staging without silently falling back to local mode.
if [[ "$HAS_URL" -eq 0 && "$HAS_TOKEN" -eq 0 && "$HAS_HOME_NS" -eq 0 ]]; then
  ENV_URL="${REMNIC_STAGING_URL:-}"
  ENV_TOKEN="${REMNIC_STAGING_TOKEN:-}"
  ENV_HOME_NS="${REMNIC_STAGING_HOME_NAMESPACE:-}"
  if [[ -n "$ENV_URL" || -n "$ENV_TOKEN" || -n "$ENV_HOME_NS" ]]; then
    if [[ -z "$ENV_URL" || -z "$ENV_TOKEN" || -z "$ENV_HOME_NS" ]]; then
      echo "live-cross-repo-watercooler: REMNIC_STAGING_URL, REMNIC_STAGING_TOKEN, and REMNIC_STAGING_HOME_NAMESPACE must all be set together" >&2
      exit 1
    fi
    PASSTHROUGH_ARGS+=("--url" "$ENV_URL" "--token" "$ENV_TOKEN" "--home-namespace" "$ENV_HOME_NS")
    if [[ "$HAS_QUERY" -eq 0 && -n "${REMNIC_STAGING_QUERY:-}" ]]; then
      PASSTHROUGH_ARGS+=("--query" "$REMNIC_STAGING_QUERY")
    fi
  fi
fi

if [[ -z "$REPORT_PATH" ]]; then
  TEMP_REPORT="$(mktemp "${TMPDIR:-/tmp}/remnic-live-watercooler-XXXXXX.json")"
  REPORT_PATH="$TEMP_REPORT"
fi

HARNESS_STATUS=0
node --conditions=remnic-source --import tsx scripts/verify-watercooler-staging.ts \
  ${PASSTHROUGH_ARGS[@]+"${PASSTHROUGH_ARGS[@]}"} \
  --report "$REPORT_PATH" >&2 || HARNESS_STATUS=$?

if [[ ! -s "$REPORT_PATH" ]]; then
  echo "live-cross-repo-watercooler: staging harness produced no report at $REPORT_PATH" >&2
  exit $(( HARNESS_STATUS != 0 ? HARNESS_STATUS : 1 ))
fi

node --input-type=module - "$REPORT_PATH" "$HARNESS_STATUS" <<'EOF'
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [reportPath, rawHarnessStatus] = process.argv.slice(2);
const harnessStatus = Number.parseInt(rawHarnessStatus ?? "1", 10);
const { evaluateWatercoolerStagingGate, P95_LIMIT_MS } = await import(
  pathToFileURL(path.resolve("scripts/check-watercooler-latency.mjs")).href
);

let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (error) {
  console.error(`live-cross-repo-watercooler: unreadable report JSON: ${error.message}`);
  process.exit(1);
}

const gate = evaluateWatercoolerStagingGate(report);
const homeRepoScope =
  typeof report.homeNamespace === "string" && report.homeNamespace.length > 0
    ? report.homeNamespace
    : typeof report.seededRepos?.[0]?.namespace === "string" && report.seededRepos[0].namespace.length > 0
      ? report.seededRepos[0].namespace
      : null;

const rawRecords = Array.isArray(report.agentQuery?.records) ? report.agentQuery.records : [];
const discoveredRecords = rawRecords.map((record) => {
  const repoScope = typeof record.namespace === "string" ? record.namespace : "";
  const repoSlug = typeof record.repoSlug === "string" ? record.repoSlug : "";
  const recordId = typeof record.recordId === "string" ? record.recordId : "";
  const knowledgeKind =
    record.knowledgeKind === "know_fact" || record.knowledgeKind === "know_fail" ? record.knowledgeKind : null;
  const differentRepoScope = Boolean(repoScope && repoSlug && homeRepoScope && repoScope !== homeRepoScope);
  return {
    recordId,
    repoScope,
    repoSlug,
    differentRepoScope,
    knowledgeKind,
    verified: record.verified === true,
  };
});

const verifiedAdjacent = discoveredRecords.filter((record) => record.verified && record.differentRepoScope);
const deadEndRecords = verifiedAdjacent.filter((record) => record.knowledgeKind === "know_fail");
const breakthroughRecords = verifiedAdjacent.filter((record) => record.knowledgeKind === "know_fact");

const rawQueryLatencyMs = report.agentQuery?.ms;
const queryLatencyMs =
  typeof rawQueryLatencyMs === "number" && Number.isFinite(rawQueryLatencyMs)
    ? Number(rawQueryLatencyMs.toFixed(3))
    : null;
const budgetMs =
  typeof report.latencyMs?.budgetMs === "number" && Number.isFinite(report.latencyMs.budgetMs)
    ? Math.min(report.latencyMs.budgetMs, P95_LIMIT_MS)
    : P95_LIMIT_MS;
const p95LatencyMs =
  typeof gate.latency.p95Ms === "number" && Number.isFinite(gate.latency.p95Ms)
    ? Number(gate.latency.p95Ms.toFixed(3))
    : null;

const assertions = {
  adjacentRepoDiscovered: verifiedAdjacent.length >= 1,
  deadEndRecordDiscovered: deadEndRecords.length >= 1 && (report.agentQuery?.deadEndMembers ?? 0) >= 1,
  breakthroughRecordDiscovered: breakthroughRecords.length >= 1 && (report.agentQuery?.breakthroughMembers ?? 0) >= 1,
  queryLatencyUnderBudget: queryLatencyMs !== null && queryLatencyMs >= 0 && queryLatencyMs < budgetMs,
  p95LatencyUnderBudget: p95LatencyMs !== null && p95LatencyMs < budgetMs && gate.latency.ok,
  stagingGatePassed: gate.ok && report.ok === true && harnessStatus === 0,
};

const failures = [...gate.failures];
if (!assertions.adjacentRepoDiscovered) {
  failures.push("receipt has no verified discovered record from a different repo scope");
}
if (!assertions.deadEndRecordDiscovered) {
  failures.push("receipt has no verified dead-end (know_fail) record from a different repo scope");
}
if (!assertions.breakthroughRecordDiscovered) {
  failures.push("receipt has no verified breakthrough (know_fact) record from a different repo scope");
}
if (!assertions.queryLatencyUnderBudget) {
  failures.push(`queryLatencyMs (${String(queryLatencyMs)}) is not < ${budgetMs} ms`);
}
if (harnessStatus !== 0 && failures.length === 0) {
  failures.push(`staging harness exited with status ${harnessStatus}`);
}

const ok = Object.values(assertions).every(Boolean);
const receipt = {
  schemaVersion: 1,
  goal: "G19",
  ok,
  mode: report.mode === "external" ? "external" : "local",
  generatedAt: typeof report.generatedAt === "string" ? report.generatedAt : new Date().toISOString(),
  query: typeof report.query === "string" ? report.query : "",
  homeRepoScope,
  queryLatencyMs,
  latencyBudgetMs: budgetMs,
  p95LatencyMs,
  sampleCount: gate.latency.recorded,
  discoveredRecords,
  deadEndRecords,
  breakthroughRecords,
  assertions,
  failures: [...new Set(failures)],
};

console.log(JSON.stringify(receipt, null, 2));
if (!ok) process.exit(1);
EOF
