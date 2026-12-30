#!/usr/bin/env bash
# Reruns the claim-dedup counts and fails unless they match receipts.log.
# Needs no network: the text pairs are in the repository.
#
# Usage: ./docs/teardowns/claim-dedup/run.sh   (after pnpm install)
#   Counts go to stdout and repeat exactly. Host details go to stderr.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/claim-dedup"
PINNED="$HERE/receipts.log"

receipt() { printf '[receipt] %s\n' "$*"; }
fail() {
  receipt "FAIL: $*" >&2
  exit 1
}
# The commit and the verdict lines say where a log was captured and that it
# matched. Neither is a result.
results() { grep -vE '^\[receipt\] (git HEAD: |results match )'; }

bench() {
  local out line
  out="$(node --import tsx "$HERE/$1")" || {
    receipt "$1 failed" >&2
    return 1
  }
  while IFS= read -r line; do receipt "$line"; done <<<"$out"
}

commit="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
receipt "node: $(node --version), $(uname -sm)" >&2

run="$(
  receipt "claim-dedup repro start"
  receipt "git HEAD: $commit"
  bench bench.mts || exit 1
  bench recall.mts || exit 1
  receipt "claim-dedup repro complete"
)" || fail "a bench failed"
printf '%s\n' "$run"

if ! diff -u <(results <"$PINNED") <(results <<<"$run") >&2; then
  fail "results differ from $PINNED"
fi
receipt "results match $PINNED"
