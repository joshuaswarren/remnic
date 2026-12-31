---
"@remnic/core": patch
"@remnic/cli": patch
"@remnic/plugin-openclaw": patch
---

Stability: stable

Add live web search with Exa as the default provider: a `web_search` MCP tool, and Exa-backed lookups in `remnic enrich`. It stays inactive until `EXA_API_KEY` is set; `webSearch.enabled: false` turns it off. Enrichment web lookups are opt-in via `enrichmentWebSearchEnabled` (default `false`), so enabling enrichment alone never sends entity names to Exa; the `web_search` tool is unaffected.
