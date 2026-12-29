---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
"@joshuaswarren/openclaw-engram": patch
---

Drain idle OpenClaw sessions without splitting active chats into single exchanges. Under session pressure the embedded service can drain sooner. Subagent capture stays on by default; set `subagentCaptureMode` to `none` to skip new subagent turns.

Stability: stable
