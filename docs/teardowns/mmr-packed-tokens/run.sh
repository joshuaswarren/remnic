#!/usr/bin/env bash
# Reruns the MMR packed-token scaffold and fails unless stdout matches receipts.log.
#
# Usage: ./docs/teardowns/mmr-packed-tokens/run.sh   (after pnpm install)
#   Counts go to stdout and repeat exactly. Timings, the commit and the verdict go
#   to stderr, so redirecting stdout to receipts.log recaptures the pin.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/mmr-packed-tokens"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}

[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
note "node $(node --version), commit $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

out="$(node --import tsx "$HERE/bench.mts")" || fail "bench.mts failed"
out="$(sed 's/^/[receipt] /' <<<"$out")"
printf '%s\n' "$out"

diff -u "$HERE/receipts.log" - <<<"$out" >&2 || fail "results differ from $HERE/receipts.log"
note "results match $HERE/receipts.log"
