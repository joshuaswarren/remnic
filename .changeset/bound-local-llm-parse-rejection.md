---
"@remnic/core": patch
Stability: stable
---

A statusless local-LLM rejection (the endpoint answered but the reply carries no
parseable extraction payload and no refusal status) is now its own terminal
failure class, `local_llm_parse_rejected`. The fingerprint is long-parked
immediately and dead-lettered once its attempt budget
(`extractionParseEmptyMaxAttempts`) is used up, so the buffer drain and the
observe path cannot re-observe and re-reject the same window forever — the loop
that drove a daemon into its 24 GB memory cap and 503'd remnic-vip for the
fleet (issue #3765). The window's turns stay buffered, no processed fingerprint
is recorded, and a dead-lettered window is reported as retained to the drain
and as a failure to fail-closed callers. The persisted retry-state parser
accepts the new class so the dead letter survives a restart.
