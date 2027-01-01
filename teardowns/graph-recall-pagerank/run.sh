#!/usr/bin/env bash
# Reruns teardown #3's repro script and fails unless its results match receipts.log.
#
# Usage: ./teardowns/graph-recall-pagerank/run.sh   (after pnpm install)
set -euo pipefail

cd "$(dirname "$0")/../.."
PINNED="teardowns/graph-recall-pagerank/receipts.log"

# The commit and Node version say where a log was captured; they are not results.
results() { grep -vE '^\[receipt\] (git HEAD|node): '; }

out="$(./scripts/repro-teardown-3-graph-pagerank.sh)"
printf '%s\n' "$out"
if ! diff -u <(results <"$PINNED") <(results <<<"$out") >&2; then
  echo "[receipt] FAIL: results differ from $PINNED" >&2
  exit 1
fi
echo "[receipt] results match $PINNED"
