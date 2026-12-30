#!/usr/bin/env bash
# Reruns the HNSW recall scaffold and fails unless its counts match receipts.log.
#
# Usage: ./docs/teardowns/hnsw-recall/run.sh   (after pnpm install)
#   Counts go to stdout and repeat exactly. Timings and host details go to stderr.
#   For other sizes, call bench.mts directly:
#   node --import tsx docs/teardowns/hnsw-recall/bench.mts 20000
#
# Spec: docs/teardowns/hnsw-recall/README.md. The pin follows
# teardowns/graph-recall-pagerank/run.sh.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/hnsw-recall"
PINNED="$HERE/receipts.log"

receipt() { printf '[receipt] %s\n' "$*"; }
fail() {
  receipt "FAIL: $*" >&2
  exit 1
}
# The commit and the verdict lines say where a log was captured and that it
# matched. Neither is a result.
results() { grep -vE '^\[receipt\] (git HEAD: |results match )'; }

commit="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
receipt "node: $(node --version), $(uname -sm)" >&2

run="$(
  receipt "hnsw-recall repro start (scaffold: synthetic vectors)"
  receipt "git HEAD: $commit"
  out="$(node --import tsx "$HERE/bench.mts" 1000 4000)" || exit 1
  while IFS= read -r line; do receipt "$line"; done <<<"$out"
  receipt "hnsw-recall repro complete"
)" || fail "bench.mts failed"
printf '%s\n' "$run"

if ! diff -u <(results <"$PINNED") <(results <<<"$run") >&2; then
  fail "results differ from $PINNED"
fi
receipt "results match $PINNED"
