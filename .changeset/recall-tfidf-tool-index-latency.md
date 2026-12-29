---
"@remnic/core": patch
---

Stability: stable

TF-IDF / MCP tool-index lookup latency: `extractTopics` now scores topics in a single pass (per-term Σ tf accumulated during the walk, IDF multiplied once per term at the end, inline tokenizer with no per-document `.replace/.split/.filter` intermediates), and `tools_discover` answers from a cached per-catalogue TF-IDF index (`mcp-tool-search-index.ts`): precomputed lowercase haystacks, IDF-weighted ranking of substring matches, AND-token fallback when the substring misses, and one capability-filter pass instead of two. `mcp-tool-search-bench.ts` measures the indexed lookup against the pre-index substring scan and pins a 25 ms per-lookup budget.
