---
"@remnic/core": patch
---

Add unit tests for the entity-timeline helpers: timestamp-token shapes (date-only, space separator, impossible dates), token-end scanning past escaped brackets, metadata and text escaping round-trips (brackets, backslashes, control characters, emoji, malformed unicode escapes), serialize→parse round-trips with escaped session keys and multi-line principals, metadata-only bullets, literal unmanaged source segments, and the section-fact origin rules (conflicting duplicate origins drop to undefined, originless facts carry no `factOrigins` field). Tests only; no runtime behavior changes.

Stability: stable
