#!/usr/bin/env bash
# Reruns teardown #6 against the kernels at two pinned commits and fails unless the
# counts match receipts.log.
#
# Usage: ./docs/teardowns/mmr-packed-tokens/run.sh   (after pnpm install)
#          Counts go to stdout and repeat exactly. Everything else goes to stderr.
#        ./docs/teardowns/mmr-packed-tokens/run.sh --time [snippets]
#          Prints CPU times instead. They vary, so nothing checks them.
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/mmr-packed-tokens"
KERNEL="packages/remnic-core/src/recall-mmr.ts"
# The commit #4223 was merged onto, then #4223, each with the git blob hash of KERNEL.
BEFORE_COMMIT="959b9839f719ed8f7884da891f2e447c4311206d"
BEFORE_BLOB="8950e7dc0f581b6551c858f215d7a2a9d24ee815"
AFTER_COMMIT="2e7b874877965c761f0f0eb9007d38388ebc6ee7"
AFTER_BLOB="2788b116f05b26393cdfb260eec91ee3b73ac0c8"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}

# Writes KERNEL as it was at a commit. A shallow clone lacks the commit, so it downloads
# the file instead. Either way the content must have the pinned hash.
kernel_at() {
  local commit="$1" blob="$2" file="$3"
  git show "$commit:$KERNEL" >"$file" 2>/dev/null ||
    curl -fsSL --retry 5 --retry-all-errors --max-time 60 -o "$file" \
      "https://raw.githubusercontent.com/joshuaswarren/remnic/$commit/$KERNEL" ||
    fail "cannot read $KERNEL at $commit from git or GitHub"
  [ "$(git hash-object "$file")" = "$blob" ] || fail "$KERNEL at $commit is not blob $blob"
}

[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
note "node $(node --version), commit $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

kernels="$(mktemp -d)"
trap 'rm -rf "$kernels"' EXIT
kernel_at "$BEFORE_COMMIT" "$BEFORE_BLOB" "$kernels/before.mts"
kernel_at "$AFTER_COMMIT" "$AFTER_BLOB" "$kernels/after.mts"

if [ "${1:-}" = "--time" ]; then
  node --import tsx "$HERE/bench.mts" "$kernels" "${2:-$HERE/snippets.txt}" --time
  exit
fi

out="$(node --import tsx "$HERE/bench.mts" "$kernels" "$HERE/snippets.txt")" || fail "bench.mts failed"
out="kernels before=$BEFORE_COMMIT after=$AFTER_COMMIT
$out"
out="$(sed 's/^/[receipt] /' <<<"$out")"
printf '%s\n' "$out"

diff -u "$HERE/receipts.log" - <<<"$out" >&2 || fail "results differ from $HERE/receipts.log"
note "results match $HERE/receipts.log"
