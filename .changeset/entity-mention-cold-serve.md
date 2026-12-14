---
"@remnic/core": patch
---

First recall after a daemon restart no longer pays the full entity-mention index build. The build now stamps its mention identity (mention epoch + entity mutation) and scope key into `state/entity-mention-index.json.meta`; a cold-slot recall serves the persisted `entity-mention-index.json` when the recorded identity still equals the live identity, skipping the `readAllEntityFiles` + `readAllMemories` corpus scan (~46 s on the incident host). A stale, missing, or scope-mismatched sidecar falls through to the existing rebuild path unchanged, and an unchanged rebuild still never rewrites the index file.

Stability: stable
