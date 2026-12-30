#!/usr/bin/env bash
# Teardown #3 repro: the graph-recall PageRank kernel, path-keyed Maps vs flat buffers.
# Candidate spec: teardowns/candidate-3-graph-pagerank.md.
#
# Runs the repo's own harness at three graph sizes. The harness fails unless both kernels
# return identical results. Counts, accuracy and result digests go to stdout and repeat
# exactly; timing and memory go to stderr.
#
# Usage: ./scripts/repro-teardown-3-graph-pagerank.sh [--variant=both|legacy|fast]
#   Run pnpm install first. both, the default, runs the ablation; legacy or fast runs
#   that kernel alone on the same budget.
set -euo pipefail

cd "$(dirname "$0")/.."
HARNESS="packages/remnic-core/scripts/bench-graph-activation.ts"

variant="${1:---variant=both}"
case "$#:$variant" in
  [01]:--variant=both | 1:--variant=legacy | 1:--variant=fast) ;;
  *)
    echo "Usage: $0 [--variant=both|legacy|fast]" >&2
    exit 2
    ;;
esac

receipt() { printf '[receipt] %s\n' "$*"; }

receipt "teardown #3 repro start"
receipt "git HEAD: $(git rev-parse --short HEAD)"
if [ ! -x node_modules/.bin/tsx ]; then
  receipt "SKIP ablation: tsx is not installed; run pnpm install"
  exit 0
fi
receipt "node: $(node --version)"
receipt "kernels: ${variant#--variant=}"
receipt "host: $(uname -sm), $(node -p 'require("node:os").cpus()[0]?.model ?? "unknown CPU"')" >&2

for nodes in 5000 10000 20000; do
  out="$(node --conditions=remnic-source --import tsx "$HARNESS" --nodes="$nodes" --reps=3 "$variant")" || {
    printf '%s\n' "$out" >&2
    receipt "FAIL: harness failed at $nodes nodes" >&2
    exit 1
  }
  printf '%s\n' "$out" >&2
  evidence="$(grep -E '^(budget|map-ops|accuracy|results-sha256) ' <<<"$out")" || {
    receipt "FAIL: harness printed no evidence at $nodes nodes" >&2
    exit 1
  }
  while IFS= read -r line; do receipt "$line"; done <<<"$evidence"
  context="$(grep -E '^(timing|memory)-' <<<"$out")" || {
    receipt "FAIL: harness printed no timing or memory at $nodes nodes" >&2
    exit 1
  }
  while IFS= read -r line; do receipt "$line" >&2; done <<<"$context"
done
receipt "teardown #3 repro complete"
