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
# Usage: ./scripts/repro-teardown-1-dec24-audit.sh
#
# Seams (same idea as REMNIC_DOCS_PARITY_ROOT):
#   REMNIC_TSX_BIN      absolute path to a tsx binary when repo-local node_modules
#                       is absent (measurement step).
#   REMNIC_SKIP_LEDGER  set to 1 to skip the GitHub ledger recount (offline runs).

set -euo pipefail

REPO="joshuaswarren/remnic"
AUDIT_DATE="2026-12-24"

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  printf '[receipt] FAIL: not inside a git worktree\n' >&2
  exit 1
}
cd "$ROOT"

receipt() { printf '[receipt] %s\n' "$*"; }
fail() { printf '[receipt] FAIL: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Step 0 — environment receipt
# ---------------------------------------------------------------------------
receipt "teardown #1 repro start — $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
receipt "git HEAD: $(git rev-parse --short HEAD)"
receipt "node: $(command -v node >/dev/null 2>&1 && node --version || echo missing)"

# ---------------------------------------------------------------------------
# Step 1 — recount the audit ledger (issues created 2026-12-24). Optional:
# needs gh + auth; REMNIC_SKIP_LEDGER=1 skips for offline runs.
# ---------------------------------------------------------------------------
if [ "${REMNIC_SKIP_LEDGER:-0}" = "1" ]; then
  receipt "SKIP ledger recount (REMNIC_SKIP_LEDGER=1)"
elif ! command -v gh >/dev/null 2>&1; then
  receipt "SKIP ledger recount (gh not installed)"
elif ! command -v node >/dev/null 2>&1; then
  receipt "SKIP ledger recount (node missing — the count needs it)"
elif command -v gh >/dev/null 2>&1; then
  if LEDGER_JSON="$(gh issue list -R "$REPO" --state all \
      --search "created:${AUDIT_DATE} in:body" --limit 100 --json number,state 2>/dev/null)"; then
    LEDGER_SUMMARY="$(LEDGER_JSON="$LEDGER_JSON" AUDIT_DATE="$AUDIT_DATE" node -e '
      const rows = JSON.parse(process.env.LEDGER_JSON ?? "[]");
      const open = rows.filter((r) => r.state === "OPEN").length;
      const closed = rows.filter((r) => r.state === "CLOSED").length;
      const inAudit = rows.filter((r) => r.number >= 4039 && r.number <= 4108).length;
      if (inAudit < 29) {
        console.error(`FAIL: ledger recount found ${inAudit} issues in #4039..#4108, expected >= 29`);
        process.exit(1);
      }
      console.log(`${rows.length} issues filed ${process.env.AUDIT_DATE}: ${open} open, ${closed} closed (audit range #4039..#4108: ${inAudit})`);
    ')" || fail "ledger recount disagrees with the audit log (expected >= 29 issues in #4039..#4108)"
    receipt "ledger: $LEDGER_SUMMARY"
    receipt "ledger source: gh issue list -R $REPO --search 'created:${AUDIT_DATE} in:body'"
  else
    receipt "SKIP ledger recount (gh not authenticated or unavailable)"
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
# Step 3 — re-time the post-fix governance near-duplicate pass at the audit's
# scales (2,000 / 5,000 / 10,000 synthetic memories) and check the growth
# shape. The audit's PRE-fix numbers (184.5 s at 10k) are history; see
# honest_negative_results #1 in the teardown. Optional: needs tsx.
# ---------------------------------------------------------------------------
TSX_BIN="${REMNIC_TSX_BIN:-$ROOT/node_modules/.bin/tsx}"
if [ ! -x "$TSX_BIN" ]; then
  receipt "SKIP measurement: tsx not found at $TSX_BIN (set REMNIC_TSX_BIN)"
else
  TMP_TS="$(mktemp "$ROOT/.repro-teardown1-XXXXXX.ts")"
  trap 'rm -f "$TMP_TS"' EXIT
  cat > "$TMP_TS" <<'EOF'
// Generated by scripts/repro-teardown-1-dec24-audit.sh — teardown #1 measurement step.
// Times the POST-fix governance near-duplicate pass (findSemanticDuplicatePairs)
// on synthetic memories shaped like the audit corpus: mostly-distinct bodies on a
// fixed vocabulary, every 12th memory a near-copy of an earlier one (same
// category, overlapping tokens, not an exact copy).
import { performance } from "node:perf_hooks";
import { findSemanticDuplicatePairs } from "./packages/remnic-core/src/maintenance/semantic-duplicate-candidates.js";

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const CATEGORIES = ["facts", "decisions", "preferences", "procedures"] as const;

function makeMemories(n: number) {
  const rand = lcg(20261224);
  const memories: Array<{ frontmatter: Record<string, unknown>; content: string }> = [];
  for (let i = 0; i < n; i += 1) {
    const isDuplicate = i >= 12 && i % 12 === 0;
    let content: string;
    let category: string;
    if (isDuplicate) {
      const src = memories[i - 12];
      category = String(src.frontmatter.category);
      content = `${src.content} followup note ${i % 97}`;
    } else {
      const words: string[] = [];
      for (let w = 0; w < 40; w += 1) words.push(`w${Math.floor(rand() * 9000)}`);
      content = `Synthetic memory body ${i}. ${words.join(" ")}`;
      category = CATEGORIES[i % CATEGORIES.length];
    }
    memories.push({
      frontmatter: {
        id: `mem-${i}`,
        category,
        confidence: 0.5 + (i % 50) / 100,
        created: `2026-01-${String(28 - (i % 28)).padStart(2, "0")}`,
      },
      content,
    });
  }
  return memories as never; // measurement-only: a subset of MemoryFile is intentional
}

findSemanticDuplicatePairs(makeMemories(200)); // warm-up

const times = new Map<number, number>();
for (const n of [2000, 5000, 10000]) {
  const memories = makeMemories(n);
  const t0 = performance.now();
  const pairs = findSemanticDuplicatePairs(memories);
  const ms = performance.now() - t0;
  times.set(n, ms);
  console.log(`SCALE ${n} ms=${ms.toFixed(1)} pairs=${pairs.length}`);
  if (pairs.length < n / 24) {
    console.error(`SHAPE FAIL: expected ~${Math.floor(n / 12)} near-duplicate pairs, got ${pairs.length}`);
    process.exit(1);
  }
}

const t2k = times.get(2000) ?? 0;
const t10k = times.get(10000) ?? 0;
if (t2k <= 0) {
  console.log("RATIO n/a (2k cell too small to divide)");
} else {
  const ratio = t10k / t2k;
  console.log(`RATIO 10000/2000 = ${ratio.toFixed(2)}x`);
  if (ratio >= 15) {
    console.error(
      `SHAPE FAIL: 10k/2k ratio ${ratio.toFixed(2)}x looks quadratic (>= 15; pure pair scans grow ~25x, post-fix is near-linear ~5x)`,
    );
    process.exit(1);
  }
}
console.log("SHAPE OK");
EOF

  # Execute the tsx binary directly: node_modules shims can be shell wrappers
  # (isolated linker), which `node` cannot parse. Receipts print before any
  # failure so a SHAPE FAIL keeps its SCALE timings in the log.
  MEASURE_STATUS=0
  MEASURE_OUT="$("$TSX_BIN" "$TMP_TS")" || MEASURE_STATUS=$?
  while IFS= read -r line; do receipt "measurement: $line"; done <<< "$MEASURE_OUT"
  if [ "$MEASURE_STATUS" -ne 0 ]; then
    fail "measurement step exited $MEASURE_STATUS (SCALE receipts above; stderr on the invoking terminal)"
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
receipt "teardown #1 repro complete — receipts above; numbers are shape receipts, not magnitude (see honest_negative_results)"
