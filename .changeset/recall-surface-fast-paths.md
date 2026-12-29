---
"@remnic/core": patch
---

Speed up local recall scoring and lexical reranking by skipping Unicode typography normalization on ASCII text, contraction expansion on text without apostrophes, and repeated-letter replacement on words without triple letters. Matching rules are unchanged.

Stability: stable
