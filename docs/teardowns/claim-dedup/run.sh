#!/usr/bin/env bash
# Runs the claim-dedup scaffold's bench and fails unless its results match receipts.log.
# Spec: docs/teardowns/claim-dedup/README.md. The pin follows
# teardowns/graph-recall-pagerank/run.sh.
#
# Usage: ./docs/teardowns/claim-dedup/run.sh   (after pnpm install)
#   Results go to stdout and repeat exactly; host details go to stderr.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/claim-dedup"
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
  receipt "claim-dedup repro start (scaffold: synthetic pairs)"
  receipt "git HEAD: $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
  out="$(node --import tsx "$HERE/bench.mts")" || exit 1
  while IFS= read -r line; do receipt "$line"; done <<<"$out"
  receipt "claim-dedup repro complete"
)" || fail "bench.mts failed"
printf '%s\n' "$run"

if ! diff -u <(results <"$PINNED") <(results <<<"$run") >&2; then
  fail "results differ from $PINNED"
fi
receipt "results match $PINNED"
