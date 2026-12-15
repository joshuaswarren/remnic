---
"@remnic/core": patch
---

Make the CLI extract command trigger extraction for real. It loaded the buffer and then printed an informational message instead of extracting; it now drains every buffered session key (real captures buffer under their session key, not "default") through the orchestrator's extraction path with the explicit force-flush options, and exits nonzero when a session's extraction is skipped or fails.

Each key's turns are grouped by durable scope pins (namespace / principal / plan / project binding) so every scope group extracts under its own pins with `clearMatchingTurns`, matching the buffer drain runner's grouping and identity-clear semantics. The shared re-authorization boundary (`reauthorizeCaptureTurns`) now treats a pin on any buffered turn as an authority pin — not only accepted or replayed captures — so a namespace grant or scope profile revoked after buffering is refused with `namespace_write_revoked` / `scope_profile_revoked` and the turns stay retained. In captureMode=explicit, ordinary (non-accepted) groups are retained, only deliberately accepted captures extract.

Fixes #3555.

Stability: stable
