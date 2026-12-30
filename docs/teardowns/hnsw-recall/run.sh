#!/usr/bin/env bash
# Runs the HNSW recall scaffold's bench and fails unless its counts match receipts.log.
# Spec: docs/teardowns/hnsw-recall/README.md. The pin follows
# teardowns/graph-recall-pagerank/run.sh.
#
# Usage: ./docs/teardowns/hnsw-recall/run.sh   (after pnpm install)
#   Counts go to stdout and repeat exactly; timings and host details go to stderr.
#   For other sizes, call bench.mts directly:
#   node --import tsx docs/teardowns/hnsw-recall/bench.mts 20000
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/hnsw-recall"
PINNED="$HERE/receipts.log"

receipt() { printf '[receipt] %s\n' "$*"; }
fail() {
  receipt "FAIL: $*" >&2
  exit 1
}
# The commit line says where the log was captured. It is not a result.
results() { grep -v '^\[receipt\] git HEAD: '; }

[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
receipt "node: $(node --version), $(uname -sm)" >&2

run="$(
  receipt "hnsw-recall repro start (scaffold: synthetic vectors)"
  receipt "git HEAD: $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  out="$(node --import tsx "$HERE/bench.mts" 1000 4000)" || exit 1
  while IFS= read -r line; do receipt "$line"; done <<<"$out"
  receipt "hnsw-recall repro complete"
)" || fail "bench.mts failed"
printf '%s\n' "$run"

if ! diff -u <(results <"$PINNED") <(results <<<"$run") >&2; then
  fail "results differ from $PINNED"
fi
receipt "results match $PINNED"
