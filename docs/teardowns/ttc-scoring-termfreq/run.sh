#!/usr/bin/env bash
# Validates the teardown #13 pinned receipt — structure, dependency pins and
# bytes — and reruns the TTC deep-recall counting bench. Fails unless the
# freshly counted receipt matches the pinned JSON byte for byte.
#
# Spec: docs/teardowns/ttc-scoring-termfreq/README.md.
# Usage: ./docs/teardowns/ttc-scoring-termfreq/run.sh   (from anywhere)
#   stdout is the pinned receipt bytes and repeats identically. Diagnostics go
#   to stderr. Set REMNIC_TEARDOWN_REQUIRE_EXACT_NODE=1 (CI does) to require
#   exact Node v22.13.0.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/ttc-scoring-termfreq"
RECEIPT="$HERE/receipt.json"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}

[ "$#" -eq 0 ] || fail "usage: run.sh (takes no arguments)"
command -v node >/dev/null || fail "node is required"

deps="$(node "$HERE/validate-receipt.mjs" --print-dependencies)"
node_pin="$(sed -n 's/^node=//p' <<<"$deps")"
tsx_pin="$(sed -n 's/^tsx=//p' <<<"$deps")"
[ -n "$node_pin" ] && [ -n "$tsx_pin" ] \
  || fail "could not read the pinned dependencies from validate-receipt.mjs"

node -e 'const [major,minor,patch]=process.versions.node.split(".").map(Number);
const [wantMajor,wantMinor,wantPatch]=process.argv[1].split(".").map(Number);
const newEnough=major>wantMajor||(major===wantMajor&&(minor>wantMinor||(minor===wantMinor&&patch>=wantPatch)));
process.exit(newEnough?0:1);' "$node_pin" \
  || fail "node ${node_pin} or newer is required, found $(node --version)"
if [ "${REMNIC_TEARDOWN_REQUIRE_EXACT_NODE:-0}" = "1" ] && [ "$(node --version)" != "v${node_pin}" ]; then
  fail "REMNIC_TEARDOWN_REQUIRE_EXACT_NODE=1: node must be exactly v${node_pin}, found $(node --version)"
fi

if [ -f pnpm-lock.yaml ]; then
  grep -q "tsx@${tsx_pin}" pnpm-lock.yaml \
    || fail "pnpm-lock.yaml does not pin tsx@${tsx_pin}"
fi

tsx_found="$(node -p 'require("tsx/package.json").version' 2>/dev/null)" \
  || fail "tsx is not installed; run pnpm install"
[ "$tsx_found" = "$tsx_pin" ] \
  || fail "installed tsx must be exactly ${tsx_pin}, found ${tsx_found}"

note "node $(node --version), tsx ${tsx_pin}"

node "$HERE/validate-receipt.mjs" "$RECEIPT" || fail "receipt structure is invalid"

fresh="$(mktemp)"
trap 'rm -f "$fresh"' EXIT
note "running the TTC scoring counting bench"
node --import tsx "$HERE/bench.mts" >"$fresh" || fail "bench.mts failed"

if ! diff -u --label pinned --label fresh "$RECEIPT" "$fresh" >&2; then
  fail "bench results differ from $RECEIPT"
fi

if command -v sha256sum >/dev/null; then
  sha=(sha256sum)
else
  sha=(shasum -a 256)
fi
(cd "$HERE" && "${sha[@]}" --check --strict SHA256SUMS >&2) || fail "receipt bytes differ from SHA256SUMS"

note "bench results, receipt structure and pins validated"
cat "$RECEIPT"
