#!/usr/bin/env bash
# Teardown #1 repro: the 2026-12-24 forensic audit of background maintenance cost.
#
# Refactors the audit into repeatable steps; see
# teardowns/2026-12-24-forensic-audit.md (and teardowns/README.md for the template).
#
# Every step prints a `[receipt]` line, so the output is itself evidence. Steps that
# need network auth or an installed toolchain skip loudly (receipt + reason) instead of
# failing, so the script is safe to run cold. Exit status reflects verification
# failures only.
#
# The measurement lives beside this script in
# scripts/repro-teardown-1-dec24-audit.measure.mts. It runs repository code through tsx
# when the repo has one, otherwise through Node's built-in TypeScript support (Node
# >= 22.15, probed first). Without an install the governance pass and the candidate
# index still run (neither imports anything beyond Node); the contradiction scan's
# module graph imports the repo's dependencies, so its tag-pass rows skip loudly
# until they are installed.
#
# Usage: ./scripts/repro-teardown-1-dec24-audit.sh
#
# Seams (same idea as REMNIC_DOCS_PARITY_ROOT):
#   REMNIC_TSX_BIN      path to a tsx binary to use instead of a repo-local one.
#   REMNIC_SKIP_LEDGER  set to 1 to skip the live GitHub ledger recount (offline runs;
#                       the snapshot ledger and the negative receipts still run).

set -euo pipefail

REPO="joshuaswarren/remnic"
AUDIT_DATE="2026-12-24"
DRAFT="teardowns/2026-12-24-forensic-audit.md"
PROGRAM="scripts/repro-teardown-1-dec24-audit.measure.mts"

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  printf '[receipt] FAIL: not inside a git worktree\n' >&2
  exit 1
}
cd "$ROOT"

receipt() { printf '[receipt] %s\n' "$*"; }
fail() { printf '[receipt] FAIL: %s\n' "$*" >&2; exit 1; }

LIVE_JSON=""
cleanup() { [ -z "$LIVE_JSON" ] || rm -f "$LIVE_JSON"; }
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Step 0 — environment receipt
# ---------------------------------------------------------------------------
# The clock goes to stderr: stdout must repeat exactly (scripts/check-teardown-scripts.mjs).
receipt "teardown #1 repro start — $(date -u '+%Y-%m-%dT%H:%M:%SZ')" >&2
receipt "git HEAD: $(git rev-parse --short HEAD)"
receipt "node: $(command -v node >/dev/null 2>&1 && node --version || echo missing)"

# ---------------------------------------------------------------------------
# Step 1 — recount the audit ledger live through gh (issues created 2026-12-24).
# Optional: needs gh + auth; REMNIC_SKIP_LEDGER=1 skips for offline runs. The
# program summarizes the JSON and sets it against the snapshot table in the draft.
# ---------------------------------------------------------------------------
if [ "${REMNIC_SKIP_LEDGER:-0}" = "1" ]; then
  receipt "SKIP live ledger recount (REMNIC_SKIP_LEDGER=1)"
elif ! command -v gh >/dev/null 2>&1; then
  receipt "SKIP live ledger recount (gh not installed)"
else
  LIVE_JSON="$(mktemp "$ROOT/.repro-teardown1-ledger-XXXXXX")"
  if gh issue list -R "$REPO" --state all --search "created:${AUDIT_DATE} in:body" \
      --limit 100 --json number,state,closedAt,body > "$LIVE_JSON" 2>/dev/null; then
    receipt "ledger source: gh issue list -R $REPO --search 'created:${AUDIT_DATE} in:body'"
  else
    rm -f "$LIVE_JSON"
    LIVE_JSON=""
    receipt "SKIP live ledger recount (gh not authenticated or unavailable)"
  fi
fi

# ---------------------------------------------------------------------------
# Step 2 — verify the #4044 fix markers still exist in source. The audit's fix
# claim depends on these: the governance pass tokenizes each memory once and
# scores only shared-rare-word peers; the contradiction tag pass builds each
# tag set once and walks a candidate index instead of every pair.
# ---------------------------------------------------------------------------
GOV="packages/remnic-core/src/maintenance/semantic-duplicate-candidates.ts"
SCAN="packages/remnic-core/src/contradiction/contradiction-scan.ts"

[ -f "$GOV" ] || fail "fix marker file missing: $GOV"
[ -f "$SCAN" ] || fail "fix marker file missing: $SCAN"

grep -Fq "export function findSemanticDuplicatePairs" "$GOV" \
  || fail "findSemanticDuplicatePairs moved out of $GOV — update teardown #1 receipts"
grep -Fq "buildJaccardCandidateIndex(" "$GOV" \
  || fail "governance pass no longer calls the shared-rare-word candidate index — the #4044 fix shape changed"
grep -Fq "const tagSets = orderedMemories.map" "$SCAN" \
  || fail "contradiction tag pass no longer builds each tag set once — the #4044 tag-pass fix moved"
grep -Fq "buildJaccardCandidateIndex(" "$SCAN" \
  || fail "contradiction tag pass no longer calls the candidate index — the #4044 fix shape changed"
receipt "fix markers present: once-per-memory tokenization + tag sets, candidate index in both passes"

# ---------------------------------------------------------------------------
# Step 3 — fixed-budget ablation + honest_negative_results receipts. The audit's
# PRE-fix numbers (184.5 s at 10k) are history; see honest_negative_results #1.
# Runs repository code without an install (see the header). Optional: skips
# loudly when no runner is available.
# ---------------------------------------------------------------------------
[ -f "$PROGRAM" ] || fail "measurement program missing: $PROGRAM"
[ -f "$DRAFT" ] || fail "teardown draft missing: $DRAFT"

run_failed() { fail "measurement step exited non-zero (receipts above; its FAIL line is on stderr)"; }

if ! command -v node >/dev/null 2>&1; then
  receipt "SKIP ablation and negative receipts: node is missing"
elif [ -n "${REMNIC_TSX_BIN:-}" ]; then
  [ -x "$REMNIC_TSX_BIN" ] || fail "REMNIC_TSX_BIN is set but not executable: $REMNIC_TSX_BIN"
  receipt "runner: tsx (REMNIC_TSX_BIN)"
  "$REMNIC_TSX_BIN" "$PROGRAM" "$DRAFT" "${LIVE_JSON:--}" "$AUDIT_DATE" || run_failed
elif [ -x "$ROOT/node_modules/.bin/tsx" ]; then
  receipt "runner: tsx (repo-local node_modules)"
  "$ROOT/node_modules/.bin/tsx" "$PROGRAM" "$DRAFT" "${LIVE_JSON:--}" "$AUDIT_DATE" || run_failed
elif node --experimental-transform-types --disable-warning=ExperimentalWarning \
    --input-type=module-typescript -e 'import { registerHooks } from "node:module"; process.exit(typeof registerHooks === "function" ? 0 : 1)' \
    >/dev/null 2>&1; then
  receipt "runner: native Node TypeScript, no install (>= 22.15)"
  REMNIC_NATIVE_TS=1 node --experimental-transform-types --disable-warning=ExperimentalWarning \
    "$PROGRAM" "$DRAFT" "${LIVE_JSON:--}" "$AUDIT_DATE" || run_failed
else
  receipt "SKIP ablation and negative receipts: no tsx, and this Node cannot run TypeScript natively (needs >= 22.15); install deps or set REMNIC_TSX_BIN"
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
receipt "teardown #1 repro complete — receipts above; work counts are fixed-budget receipts, wall-clock is context only (see honest_negative_results)"
