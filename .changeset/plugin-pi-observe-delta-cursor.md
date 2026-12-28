---
"@remnic/plugin-pi": patch
Stability: stable
---

Fix a synchronous main-thread freeze in plugin-pi's session_shutdown replay (#14859): the branch dedupe scan re-parsed every branch entry through `toObserveMessage`/`parsePiMessageParts`, which cost ~333s on 757MB session files. The plugin now keeps an identity-keyed delta cursor (`liveObservedRawMessages`) of raw message objects already delivered by live observes, so the shutdown scan skips them with an O(1) Map lookup and only parses cursor misses against the replay-key set. Both the branch scan and the observe parse loop also yield to the event loop whenever a synchronous stretch exceeds 5ms, so a large unobserved tail can no longer freeze the host.
