---
"@remnic/core": patch
"@remnic/cli": patch
---

Redact nested secrets recursively in `remnic config` output. The command now parses the config file and applies the shared admin-surface redaction (`redactSensitive`, exposed via the new `@remnic/core/admin/admin-surfaces` subpath export) instead of an exact top-level key regex, so nested credentials such as replica-peer tokens no longer print in cleartext. Files that fail JSON parsing fall back to a conservative regex that redacts sensitive-key values at any depth.

Stability: stable
