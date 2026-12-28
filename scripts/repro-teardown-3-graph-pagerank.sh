#!/usr/bin/env bash
# Teardown #3 repro: the graph-recall PageRank kernel, path-keyed Maps vs flat buffers.
# Candidate spec: teardowns/candidate-3-graph-pagerank.md.
#
# Runs the repo's own harness at three graph sizes. The harness fails unless both kernels
# return identical results. Map-operation counts go to stdout; timings go to stderr.
#
# Usage: ./scripts/repro-teardown-3-graph-pagerank.sh   (after pnpm install)
set -euo pipefail

cd "$(dirname "$0")/.."
HARNESS="packages/remnic-core/scripts/bench-graph-activation.ts"

receipt() { printf '[receipt] %s\n' "$*"; }

receipt "teardown #3 repro start"
receipt "git HEAD: $(git rev-parse --short HEAD)"
if [ ! -x node_modules/.bin/tsx ]; then
  receipt "SKIP ablation: tsx is not installed; run pnpm install"
  exit 0
fi
receipt "node: $(node --version)"
receipt "host: $(uname -sm), $(node -p 'require("node:os").cpus()[0]?.model ?? "unknown CPU"')" >&2

for nodes in 5000 10000 20000; do
  out="$(node --conditions=remnic-source --import tsx "$HARNESS" --nodes="$nodes" --reps=1)" || {
    printf '%s\n' "$out" >&2
    receipt "FAIL: harness failed at $nodes nodes" >&2
    exit 1
  }
  printf '%s\n' "$out" >&2
  counts="$(grep '^map-ops ' <<<"$out")" || {
    receipt "FAIL: harness printed no map-ops counts at $nodes nodes" >&2
    exit 1
  }
  while IFS= read -r line; do receipt "$line"; done <<<"$counts"
done
receipt "teardown #3 repro complete"
