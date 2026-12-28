---
"@remnic/core": patch
"@remnic/cli": patch
---

Stability: stable

After `remnic init`, `standup`, `okf lint`, and `meetings list` work without `OPENAI_API_KEY`. Doctor reports the missing key instead of a config parse failure, and extraction explains how to configure a provider if none is available.
