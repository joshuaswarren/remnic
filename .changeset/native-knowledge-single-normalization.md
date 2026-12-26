---
"@remnic/core": patch
---

Stability: stable

`searchNativeKnowledge` normalized every chunk's metadata text twice per recall — once to build the searchable text and once more inside the tokenizer — and then normalized seven metadata fields a third time to score the metadata boost. Each field is now normalized exactly once, the searchable text is the joined normalized fields, and the boost reuses those normalized values.

Scores, ranking and result sets are unchanged: the parity gate in `packages/remnic-core/scripts/bench-native-knowledge-search.ts` asserts identical results on every rep, and `tests/native-knowledge-search-parity.test.ts` compares the live search against a copy of the previous implementation across the fixture corpus (the copy decodes fields with the shared `optionalString` decoder, which selects the same fields).

Measured on a 500-chunk workspace corpus (matched ABBA, 15 reps): 63.9 ms/query → 40.7 ms/query (1.57×).
