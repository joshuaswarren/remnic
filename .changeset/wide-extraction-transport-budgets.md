---
"@remnic/core": patch
---
Stability: stable

local LLM: extraction calls no longer die at undici's 300s header budget on
proxied hosts. When the standard egress-proxy environment variables name the
route, the chat transport chains a ProxyAgent over the same proxy with the
route's budgets instead of leaving the managed dispatcher's 300s cap in place
(wB1 root cause 2026-11-30: Spark extraction calls over 300s died with a bare
`fetch failed`). The extraction operation's abort and dispatcher budgets are
floored at fifteen minutes (`EXTRACTION_MIN_TRANSPORT_BUDGET_MS`), and a
dispatcher-carrying request that a runtime rejects with UND_ERR_INVALID_ARG
(node 26) falls back to the bundled undici's fetch so the
`REMNIC_LOCAL_LLM_DIRECT` escape hatch keeps working.
