---
"@remnic/core": patch
---

Stability: stable

`searchNativeKnowledge` built a token set for every chunk on every recall — splitting each chunk's searchable text and hashing every token into a `Set` — only to ask whether a handful of query tokens were present. The chunk text is now padded with spaces once and each query token is probed with a single space-delimited `includes`, which answers the same question without the per-chunk token set.

Scores, ranking and result sets are unchanged: the search text is space-separated with no whitespace runs, so " <token> " is present in the padded text exactly when the token was a whole token of the chunk.

Measured on a 500-chunk workspace corpus (matched ABBA, 15 reps): 39.3 ms/query → 22.9 ms/query (1.72×) against the single-normalization implementation, and 59.0 ms/query → 20.5 ms/query (2.88×) against the original implementation.
