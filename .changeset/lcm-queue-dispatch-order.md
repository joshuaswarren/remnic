---
"@remnic/core": patch
---

Dispatch LCM observe jobs from an enqueue-order list instead of re-scanning the whole pending map on every start, removing the O(pending²) fan-out cost when a resume walk or a busy host queues many sessions at once. FIFO order, per-session coalescing, and idle waits are unchanged.

Stability: stable
