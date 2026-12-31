#!/usr/bin/env bash
# Validates the teardown #10 scaffold's pinned receipt — structure, dependency
# pins and bytes — and reruns the scoped FTS counting bench. The run fails
# unless the freshly counted rows match the pinned JSON exactly.
#
# Spec: docs/teardowns/lcm-prefix-bm25/README.md. The byte pin follows
# docs/teardowns/sparse-kv-dflash2/SHA256SUMS.
#
# Usage: ./docs/teardowns/lcm-prefix-bm25/run.sh   (from anywhere)
#   stdout is the pinned receipt bytes and repeats exactly. Tool checks and the
#   verdict go to stderr. The receipt's dependencies block is the pin; run.sh
#   refuses older toolchains and accepts newer ones. Set
#   REMNIC_TEARDOWN_REQUIRE_EXACT_NODE=1 (the CI receipt job does) to also fail
#   on a Node minor mismatch.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/lcm-prefix-bm25"
RECEIPT="$HERE/receipt.json"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}

command -v node >/dev/null || fail "node is required"
command -v pnpm >/dev/null || fail "pnpm is required; see the packageManager field in package.json"

deps="$(node "$HERE/validate-receipt.mjs" --print-dependencies)"
node_pin="$(sed -n 's/^node=//p' <<<"$deps")"
pnpm_pin="$(sed -n 's/^pnpm=//p' <<<"$deps")"
sqlite_pin="$(sed -n 's/^better-sqlite3=//p' <<<"$deps")"
[ -n "$node_pin" ] && [ -n "$pnpm_pin" ] && [ -n "$sqlite_pin" ] \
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

# The lockfile must carry the exact better-sqlite3 pin; a drifted lockfile is
# what the future bench would silently measure against.
grep -q "better-sqlite3@${sqlite_pin}:" pnpm-lock.yaml \
  || fail "pnpm-lock.yaml does not pin better-sqlite3@${sqlite_pin}"

# The bench loads the installed package, not the lockfile. Resolve the package
# through node_modules exactly as the bench does and reject a stale or mismatched install.
sqlite_installed="$(node -p 'require("better-sqlite3/package.json").version' 2>/dev/null)" \
  || fail "better-sqlite3 is not installed; run pnpm install"
[ "$sqlite_installed" = "$sqlite_pin" ] \
  || fail "installed better-sqlite3 must be exactly ${sqlite_pin}, found ${sqlite_installed}"

note "node $(node --version), pnpm $(pnpm --version), better-sqlite3 ${sqlite_pin}"

node "$HERE/validate-receipt.mjs" "$RECEIPT" || fail "receipt structure is invalid"
[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"

note "running the scoped FTS counting bench"
actual="$(node --import tsx "$HERE/bench.mts")" || fail "bench.mts failed"
if ! diff -u "$RECEIPT" <(printf '%s\n' "$actual") >&2; then
  fail "bench results differ from $RECEIPT"
fi

# Byte pin: SHA256SUMS ships with the hash of the receipt's exact bytes, so
# canonical-format drift fails even when the measured values are unchanged.
# The verdict goes to stderr; stdout stays the receipt.
# sha256sum is missing on macOS 14 and earlier; shasum -a 256 is the fallback.
if command -v sha256sum >/dev/null; then
  checksum_check=(sha256sum --check --strict SHA256SUMS)
else
  checksum_check=(shasum -a 256 --check --strict SHA256SUMS)
fi
( cd "$HERE" && "${checksum_check[@]}" >&2 ) || fail "receipt bytes differ from SHA256SUMS"

note "bench results, receipt structure and pins validated"

cat "$RECEIPT"
