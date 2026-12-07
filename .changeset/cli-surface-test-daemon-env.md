---
"@remnic/cli": patch
---
Stability: stable

Test-only change: the CLI command-surface test now clears `REMNIC_DAEMON_URL`
and the legacy `ENGRAM_DAEMON_URL` for its run, so it passes on hosts
configured for a remote daemon. No runtime behavior changes.
