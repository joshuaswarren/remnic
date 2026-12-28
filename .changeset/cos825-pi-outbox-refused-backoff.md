---
"@remnic/plugin-pi": patch
Stability: stable
---

Refused observe captures now back off like retryable ones (COS-825 follow-up). A capture the daemon permanently rejected (4xx) or refused on credentials (401/403) never recorded a persisted retry delay. It therefore stayed due forever: the drain coalescer started a drain on every successful live observe from every pane, re-sent the refused capture, and repeated the rejection warning on every turn. A credential-rejected head also stopped every drain, so captures from other sessions queued behind it never delivered. Every failed send now persists its attempt count and capped, jittered delay. A refused capture is retried only once it is due, and a backed-off head steps aside so other sessions deliver. Refused captures still stay queued and are never dropped.
