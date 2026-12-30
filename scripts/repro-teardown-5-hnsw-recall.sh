#!/usr/bin/env bash
# Teardown #5 repro: HNSW graph settings on real embeddings, at a fixed distance budget.
#
# Page: docs/teardowns/hnsw-recall/README.md. Its other counts come from run.sh there.
# Usage: ./scripts/repro-teardown-5-hnsw-recall.sh [--corpus=0|1|2|all]   (after pnpm install)
#
#   no flag    skips, so checks that run every teardown script do not download
#   --corpus   downloads that corpus (413 MB each), checks its SHA-256, reruns the
#              ablation and fails unless every count is within tolerance of the pin
#
# Downloads are kept in $REMNIC_TEARDOWN_CACHE (default: a directory under $TMPDIR).
# Counts go to stdout. CPU times and host details go to stderr. To capture a new pin,
# set REMNIC_TEARDOWN_CAPTURE=1, which skips the comparison.
set -euo pipefail

cd "$(dirname "$0")/.."
HERE="docs/teardowns/hnsw-recall"
PINNED="$HERE/real-embeddings.receipts.log"
CACHE="${REMNIC_TEARDOWN_CACHE:-${TMPDIR:-/tmp}/remnic-teardown-hnsw-recall}"
DATASET="https://huggingface.co/datasets/Qdrant/dbpedia-entities-openai3-text-embedding-3-small-1536-100K"
REVISION="0d5fd00fbc5a9c0c836d70cd409f7e461255e572"
SHA256=(
  30d3ef775f4a68c1ce3c9214ced4245a24b66b107eec82e3ad427fdda2d91cc8
  03dd0c3c9919d1df87fc247208a162d94e9581c2a19270baf25e1a373b3e3f33
  10adb6ed005ac8e4a52211e19116b919555887521ab664dab1cbb5fec4111a3a
)

receipt() { printf '[receipt] %s\n' "$*"; }
fail() {
  receipt "FAIL: $*" >&2
  exit 1
}
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1; }

# Prints the path of a verified corpus, downloading it if needed.
fetch() {
  local name="train-0000$1-of-00004.parquet" want="${SHA256[$1]}"
  local file="$CACHE/$name"
  if [ ! -f "$file" ] || [ "$(sha256 "$file")" != "$want" ]; then
    mkdir -p "$CACHE"
    curl -fsSL --retry 5 --retry-all-errors -o "$file.partial" "$DATASET/resolve/$REVISION/data/$name" ||
      fail "could not download $name"
    [ "$(sha256 "$file.partial")" = "$want" ] || fail "$name does not match its pinned SHA-256"
    mv "$file.partial" "$file"
  fi
  printf '%s\n' "$file"
}

ablate() { node --import tsx "$HERE/ablate.mts" "$@"; }

# Reruns one corpus and compares it with the pin.
run_corpus() {
  local file out verdict
  file="$(fetch "$1")"
  receipt "corpus=$1 sha256=${SHA256[$1]}"
  out="$(
    ablate --corpus="$file" --label="$1" --size=20000 --ef=20,40,80,160,320 --rescore=on,off &&
      ablate --corpus="$file" --label="$1" --size=5000 --ef=20,40,80,160,320 --rescore=on,off \
        --m=16,8,32 --ef-construction=200,100,400
  )" || fail "ablate.mts failed on corpus $1"
  while IFS= read -r line; do receipt "$line"; done <<<"$out"
  if [ -n "${REMNIC_TEARDOWN_CAPTURE:-}" ]; then
    receipt "SKIP comparison with the pin: REMNIC_TEARDOWN_CAPTURE is set"
    return 0
  fi
  verdict="$(node "$HERE/compare.mjs" "$PINNED" "$1" <<<"$out")" || fail "corpus $1 does not reproduce $PINNED"
  receipt "$verdict"
}

case "${1:-}" in
  "") corpora=() ;;
  --corpus=all) corpora=(0 1 2) ;;
  --corpus=[012]) corpora=("${1#--corpus=}") ;;
  *) fail "usage: $0 [--corpus=0|1|2|all]" ;;
esac

[ -x node_modules/.bin/tsx ] || fail "tsx is not installed; run pnpm install"
receipt "teardown #5 repro start"
receipt "node: $(node --version), $(uname -sm)" >&2
if [ "${#corpora[@]}" -eq 0 ]; then
  receipt "SKIP real embeddings: pass --corpus=0, 1, 2 or all (413 MB each)"
else
  for corpus in "${corpora[@]}"; do run_corpus "$corpus"; done
fi
receipt "teardown #5 repro complete"
