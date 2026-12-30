#!/usr/bin/env bash
# Pins the surface-normalization scaffold's stdout against receipts.log.
# Spec: docs/teardowns/surface-normalization/README.md. The pin follows
# teardowns/graph-recall-pagerank/run.sh.
#
# Usage: ./docs/teardowns/surface-normalization/run.sh
#   The stub pins no measured results yet, so stdout is the two scaffold frame
#   lines and repeats exactly. Host details and the verdict go to stderr. The
#   teardown pull request runs its bench between the frame lines and recaptures
#   the stub; see README "Before publishing".
set -euo pipefail

cd "$(dirname "$0")/../../.."
HERE="docs/teardowns/surface-normalization"
PINNED="$HERE/receipts.log"

note() { printf '[receipt] %s\n' "$*" >&2; }
fail() {
  note "FAIL: $*"
  exit 1
}

note "host $(uname -sm), commit $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

run="$(cat <<'EOT'
[receipt] surface-normalization repro start (stub: no counts pinned yet)
[receipt] surface-normalization repro complete
EOT
)"
printf '%s\n' "$run"

diff -u "$PINNED" - <<<"$run" >&2 || fail "results differ from $PINNED"
note "results match $PINNED"
