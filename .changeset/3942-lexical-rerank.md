---
"@remnic/core": minor
"@remnic/plugin-openclaw": minor
---

Recall re-ranking (issue #3942):

- New `rerankProvider: "lexical"` reorders candidates in process, with no model or network call. On LoCoMo's held-out conversations the right memory came first for 34.8% of questions instead of 30.1% (fused FTS5 and vector candidates), at about 1 ms per recall. `"local"` stays the default and `rerankEnabled` stays off.
- Fix `rerankProvider: "local"` having no effect with small models. The prompt sent candidate file paths, the model shortened them when it copied them back, and the ranking was dropped without a word. Candidates are now numbered. With Qwen3-1.7B the model's order took effect on 39 of 78 questions instead of none, and a re-rank took about 42% less time.

Stability: stable
