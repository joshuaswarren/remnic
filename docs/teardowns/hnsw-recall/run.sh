#!/usr/bin/env bash
# Stub repro for the HNSW recall teardown. Spec: docs/teardowns/hnsw-recall/README.md.
#
# Usage: ./docs/teardowns/hnsw-recall/run.sh [vectors...]   (default: 1000 4000)
#   Run pnpm install first. Counts go to stdout and repeat exactly; timings and host
#   details go to stderr.
#
# Before publishing: raise the default sizes, add real embeddings, and compare stdout
# with a pinned receipts.log, as teardowns/graph-recall-pagerank/run.sh does.
set -euo pipefail

cd "$(dirname "$0")/../../.."
if [ "$#" -eq 0 ]; then set -- 1000 4000; fi

receipt() { printf '[receipt] %s\n' "$*"; }

receipt "hnsw-recall repro start (stub: synthetic vectors, no pinned results)"
receipt "git HEAD: $(git rev-parse --short HEAD)"
if [ ! -x node_modules/.bin/tsx ]; then
  receipt "SKIP recall: tsx is not installed; run pnpm install"
  exit 0
fi
receipt "node: $(node --version), $(uname -sm)" >&2

out="$(node --import tsx docs/teardowns/hnsw-recall/bench.mts "$@")" || {
  receipt "FAIL: bench.mts failed" >&2
  exit 1
}
while IFS= read -r line; do receipt "$line"; done <<<"$out"
receipt "hnsw-recall repro complete"
