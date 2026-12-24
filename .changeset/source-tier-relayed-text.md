---
"@remnic/core": patch
---

Stability: stable

Relayed messages from other agents and host notices no longer become standing rules or corrections, even though they arrive as user turns. Each memory source now records a `tier`: `human_explicit`, `agent_inferred` or `peer_forwarded`. A memory known only from relayed text stays in its own namespace and is not copied to shared or team stores. Recall skips relayed rules that an older version stored; the files are kept.
