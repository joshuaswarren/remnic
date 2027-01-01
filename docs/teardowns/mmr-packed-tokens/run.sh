#!/usr/bin/env bash
# Reruns the MMR packed-token benchmark and fails unless stdout matches receipts.log.
# Needs no network: corpus-words.txt is in the repository, and the corpus receipt
# line pins its sha256.
#
# Usage: ./docs/teardowns/mmr-packed-tokens/run.sh   (after pnpm install)
#   Counts go to stdout and repeat exactly. Host details go to stderr.
#   Redirecting stdout to receipts.log recaptures the pin.
#   --time measures CPU time instead and prints a verdict. It needs git history,
#   varies between runs, and is not checked against a pin; timings.log has three runs.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/mmr-packed-tokens"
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
  out="$(node --import tsx "$HERE/bench.mts" "$@")" || return 1
  while IFS= read -r line; do receipt "$line"; done <<<"$out"
}

commit="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
receipt "node: $(node --version), $(uname -sm)" >&2

case "${1:-}" in
  "") ;;
  --time)
    timed="$(node --import tsx "$HERE/time.mts")" || fail "time.mts failed"
    while IFS= read -r line; do receipt "$line"; done <<<"$timed"
    exit 0
    ;;
  *) fail "unknown argument: $1" ;;
esac

run="$(
  receipt "mmr-packed-tokens repro start"
  receipt "git HEAD: $commit"
  bench || exit 1
  receipt "mmr-packed-tokens repro complete"
)" || fail "bench.mts failed"
printf '%s\n' "$run"

if ! diff -u <(results <"$PINNED") <(results <<<"$run") >&2; then
  fail "results differ from $PINNED"
fi
receipt "results match $PINNED"
