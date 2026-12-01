---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
Stability: stable
---

Raise the extraction judge per-call timeout default from 20s to 90s (`extractionJudgeTimeoutMs`). The 20s default assumed the small fast judge model; when the judge runs on the big shared core model (13-22s per compact call, 41s verbose) and shares the local-LLM queue with extraction generations, attempts measured 20s+ and the old default aborted 300 judge calls in one observed hour on the w91 jarvis-ml deployment. Fail-open behavior is unchanged; explicit values keep the 3,600,000 ms (1 h) ceiling.
