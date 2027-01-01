#!/usr/bin/env bash
# Teardown #12: alias work in entity resolution before and after #4207.
#
# Usage, from anywhere:
#   run.sh             validate the pinned receipt and print it (no install needed)
#   run.sh bench       run bench.mts and print a fresh measured receipt
#   run.sh reproduce   run bench.mts and fail unless its verdict and rows match the
#                      pinned receipt; fails at once while that is the empty stub
#
# stdout is a receipt and repeats exactly on one host and commit. Everything else
# goes to stderr. Set REMNIC_TEARDOWN_REQUIRE_EXACT_NODE=1 (CI does) to refuse any
# Node other than the pinned one.

set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/entity-prepared-aliases"
RECEIPT="$HERE/receipt.json"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}
field() { node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))'"$2" "$1"; }

MODE="${1:-check}"
case "$MODE" in
  check | bench | reproduce) ;;
  *) fail "unknown mode '$MODE'; usage: run.sh [bench|reproduce]" ;;
esac
[ "$#" -le 1 ] || fail "usage: run.sh [bench|reproduce]"
command -v node >/dev/null || fail "node is required"

node "$HERE/validate-receipt.mjs" "$RECEIPT" || fail "receipt.json is invalid"
# macOS 14 and earlier have no sha256sum.
if command -v sha256sum >/dev/null; then sha=(sha256sum); else sha=(shasum -a 256); fi
(cd "$HERE" && "${sha[@]}" --check --strict SHA256SUMS >&2) || fail "receipt.json differs from SHA256SUMS"

node_pin="$(field "$RECEIPT" .dependencies.node)"
if [ "$(node --version)" != "v$node_pin" ]; then
  [ "${REMNIC_TEARDOWN_REQUIRE_EXACT_NODE:-0}" != "1" ] || fail "node must be v$node_pin, found $(node --version)"
  note "node $(node --version) differs from the pinned v$node_pin"
fi

status="$(field "$RECEIPT" .status)"
if [ "$MODE" = "check" ]; then
  note "pinned receipt is valid (status $status); no benchmark ran"
  cat "$RECEIPT"
  exit 0
fi
if [ "$MODE" = "reproduce" ] && [ "$status" != "measured" ]; then
  fail "receipt.json is an empty stub (status $status): pin a measured receipt before reproducing"
fi

tsx_pin="$(field "$RECEIPT" .dependencies.tsx)"
tsx_found="$(node -p 'require("tsx/package.json").version' 2>/dev/null)" || fail "tsx is not installed; run pnpm install"
[ "$tsx_found" = "$tsx_pin" ] || fail "tsx must be $tsx_pin, found $tsx_found"

fresh="$(mktemp)"
trap 'rm -f "$fresh"' EXIT
node --import tsx "$HERE/bench.mts" >"$fresh" || fail "bench.mts failed"

if [ "$MODE" = "reproduce" ]; then
  node "$HERE/validate-receipt.mjs" "$fresh" || fail "the fresh receipt is invalid"
  # commit and hardware say where a run happened; the counts must match on any host.
  result() {
    node -p 'const { verdict, rows } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      JSON.stringify({ verdict, rows }, null, 2)' "$1"
  }
  diff -u --label pinned --label fresh <(result "$RECEIPT") <(result "$fresh") >&2 \
    || fail "verdict or rows differ from the pinned receipt"
  note "verdict and rows match the pinned receipt"
fi
cat "$fresh"
