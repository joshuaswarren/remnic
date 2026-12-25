---
"@remnic/core": patch
---

context_checkpoint refuses a missing or empty sessionKey/context at the MCP
boundary instead of substituting "" — previously a call without the advertised
required fields wrote an empty checkpoint file and reported saved:true (#4053).

Stability: stable
