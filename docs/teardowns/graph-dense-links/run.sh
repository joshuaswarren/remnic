#!/usr/bin/env bash
# Validates the teardown #11 scaffold's pinned receipt — structure, dependency
# pins and bytes — and, in `reproduce` mode, reruns the endpoint-read counting
# bench against it. No benchmark runs in the default mode, and none exists
# yet, by design: the bench lands with the teardown pull request (README
# "Before publishing").
#
# `reproduce` fails cleanly while receipt.json is the empty stub: exit 1, one
# FAIL line on stderr, nothing on stdout, so nothing can pass for a
# reproduction before a receipt is pinned. The default mode stays green on the
# stub so the run-twice gate (scripts/check-teardown-scripts.mjs) pins the
# stub's bytes from the first commit.
#
# Spec: docs/teardowns/graph-dense-links/README.md. The byte pin follows
# docs/teardowns/lcm-prefix-bm25/SHA256SUMS.
#
# Usage: ./docs/teardowns/graph-dense-links/run.sh             (from anywhere)
#        ./docs/teardowns/graph-dense-links/run.sh reproduce
#   stdout is the pinned receipt bytes (default) or the fresh bench receipt
#   (reproduce) and repeats exactly. Tool checks and the verdict go to stderr.
#   The receipt's dependencies block is the pin; run.sh refuses older
#   toolchains and accepts newer ones. Set REMNIC_TEARDOWN_REQUIRE_EXACT_NODE=1
#   (the CI receipt job does) to also fail on a Node minor mismatch.

set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/graph-dense-links"
RECEIPT="$HERE/receipt.json"
BENCH="$HERE/bench.mts"
MODE="${1:-check}"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}

case "$MODE" in
  check | reproduce) ;;
  *) fail "unknown mode '$MODE'; usage: run.sh [reproduce]" ;;
esac
[ "$#" -le 1 ] || fail "usage: run.sh [reproduce]"

command -v node >/dev/null || fail "node is required"
command -v pnpm >/dev/null || fail "pnpm is required; see the packageManager field in package.json"

deps="$(node "$HERE/validate-receipt.mjs" --print-dependencies)"
node_pin="$(sed -n 's/^node=//p' <<<"$deps")"
pnpm_pin="$(sed -n 's/^pnpm=//p' <<<"$deps")"
tsx_pin="$(sed -n 's/^tsx=//p' <<<"$deps")"
[ -n "$node_pin" ] && [ -n "$pnpm_pin" ] && [ -n "$tsx_pin" ] \
  || fail "could not read the pinned dependencies from validate-receipt.mjs"

node -e 'const [major,minor,patch]=process.versions.node.split(".").map(Number);
const [wantMajor,wantMinor,wantPatch]=process.argv[1].split(".").map(Number);
const newEnough=major>wantMajor||(major===wantMajor&&(minor>wantMinor||(minor===wantMinor&&patch>=wantPatch)));
process.exit(newEnough?0:1);' "$node_pin" \
  || fail "node ${node_pin} or newer is required, found $(node --version)"
if [ "${REMNIC_TEARDOWN_REQUIRE_EXACT_NODE:-0}" = "1" ] && [ "$(node --version)" != "v${node_pin}" ]; then
  fail "REMNIC_TEARDOWN_REQUIRE_EXACT_NODE=1: node must be exactly v${node_pin}, found $(node --version)"
fi

node -e 'const [major,minor,patch]=process.argv[1].split(".").map(Number);
const [wantMajor,wantMinor,wantPatch]=process.argv[2].split(".").map(Number);
const newEnough=major>wantMajor||(major===wantMajor&&(minor>wantMinor||(minor===wantMinor&&patch>=wantPatch)));
process.exit(newEnough?0:1);' "$(pnpm --version)" "$pnpm_pin" \
  || fail "pnpm ${pnpm_pin} or newer is required, found $(pnpm --version)"

# The lockfile must carry the exact tsx pin: the bench loads the core TypeScript
# sources through it, so a drifted lockfile is what it would silently measure with.
grep -q "tsx@${tsx_pin}:" pnpm-lock.yaml \
  || fail "pnpm-lock.yaml does not pin tsx@${tsx_pin}"

note "node $(node --version), pnpm $(pnpm --version), tsx ${tsx_pin}"

node "$HERE/validate-receipt.mjs" "$RECEIPT" || fail "receipt structure is invalid"

# Byte pin: the stub ships with the hash of its exact bytes, so the pin is
# exercised from the first commit. The verdict goes to stderr; stdout stays the
# receipt.
# sha256sum is missing on macOS 14 and earlier; shasum -a 256 is the fallback.
if command -v sha256sum >/dev/null; then
  checksum_check=(sha256sum --check --strict SHA256SUMS)
else
  checksum_check=(shasum -a 256 --check --strict SHA256SUMS)
fi
( cd "$HERE" && "${checksum_check[@]}" >&2 ) || fail "receipt bytes differ from SHA256SUMS"

if [ "$MODE" = "check" ]; then
  note "receipt structure and pins validated; no benchmark ran (scaffold)"
  cat "$RECEIPT"
  exit 0
fi

# ---------------------------------------------------------------------------
# reproduce: nothing to reproduce until a measured receipt is pinned.
# ---------------------------------------------------------------------------
status="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).status" "$RECEIPT")"
if [ "$status" != "measured" ]; then
  fail "receipt.json is an empty stub (status ${status}): pin a measured receipt before reproducing"
fi

pinned_commit="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).commit" "$RECEIPT")"
# Outside a git worktree rev-parse prints `HEAD` to stdout and fails; the
# assignment carries that failure, so the fallback never mixes with its output.
head_commit="$(git rev-parse HEAD 2>/dev/null)" || head_commit="unknown"
[ "$head_commit" = "$pinned_commit" ] \
  || note "receipt pinned at ${pinned_commit:0:9}, rerunning at ${head_commit:0:9}"

[ -f "$BENCH" ] || fail "bench.mts is missing: the counting bench lands with the teardown pull request (README, Before publishing)"
# The bench loads tsx, not the lockfile. Resolve it through node_modules exactly
# as the bench does and reject a stale or mismatched install.
tsx_installed="$(node -p 'require("tsx/package.json").version' 2>/dev/null)" \
  || fail "tsx is not installed; run pnpm install"
[ "$tsx_installed" = "$tsx_pin" ] \
  || fail "installed tsx must be exactly ${tsx_pin}, found ${tsx_installed}"

note "running the endpoint-read counting bench"
fresh="$(node --import tsx "$BENCH")" || fail "bench.mts failed"

fresh_file="$(mktemp)"
trap 'rm -f "$fresh_file"' EXIT
printf '%s\n' "$fresh" >"$fresh_file"
node "$HERE/validate-receipt.mjs" "$fresh_file" || fail "the fresh bench receipt is invalid"

# Only the counts are pinned. commit and hardware record where the pinned run
# happened and are reported above, never compared: the rows must reproduce on
# any host.
pick='const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
console.log(JSON.stringify({ verdict: r.verdict, rows: r.rows }, null, 2))'
if ! diff -u --label pinned --label fresh <(node -e "$pick" "$RECEIPT") <(node -e "$pick" "$fresh_file") >&2; then
  fail "bench verdict or rows differ from $RECEIPT"
fi
note "bench verdict and rows match $RECEIPT"

printf '%s\n' "$fresh"
