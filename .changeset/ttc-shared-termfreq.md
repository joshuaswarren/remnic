---
"@remnic/core": patch
---

Speed up `applyTtcScoring` (deep recall `scoringMode: "ttc"`) with one shared `termFreq` pass per working-set entry: `rocchioPrfScores` and `fisherLdaScores` now take an optional precomputed `docTermFreqs` map instead of re-tokenizing every document's content three times over the same `contents` map (~3N tokenizations -> N, plus the expanded-query norm hoisted out of the per-doc cosine loop) — ~1.3x faster on an 800-entry scoring pass, with bit-identical fused scores. The exported scorer signatures keep a content-map fallback so standalone callers are unchanged.

Stability: stable
