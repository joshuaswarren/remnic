---
"@remnic/core": patch
---

Stability: stable

Keep durable observe capture working when the extraction buffer reaches its session, turn or text limit. File and WAL stores now write overflow to bounded drain claims before acknowledging the request. The daemon or worker picks them up automatically, including after a restart, without evicting other sessions or changing the capture's original scope.
