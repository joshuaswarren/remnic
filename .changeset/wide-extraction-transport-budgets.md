---
"@remnic/core": patch
---
Stability: stable

local LLM: extraction calls no longer die at undici's 300s header budget on
proxied hosts. When the standard egress-proxy environment variables name the
route, the chat transport chains a ProxyAgent over the same proxy with the
route's budgets instead of leaving the managed dispatcher's 300s cap in place
(root cause: extraction completions over 300s died with a bare
`fetch failed` through a managed proxy dispatcher). The extraction operation's
dispatcher inactivity budgets are floored at fifteen minutes
(`EXTRACTION_MIN_TRANSPORT_BUDGET_MS`); the abort budget still honors the
configured ceiling and operator timeout. Also, a
dispatcher-carrying request that a runtime rejects with UND_ERR_INVALID_ARG
(node 26) falls back to the bundled undici's fetch so the
`REMNIC_LOCAL_LLM_DIRECT` escape hatch keeps working.
