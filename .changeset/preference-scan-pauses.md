---
"@remnic/core": patch
---

The first recall after a restart no longer waits for the startup warmup to look for preferences in every memory. On a store of 150,000 memories that scan held the event loop for about 150 ms. It now pauses every few milliseconds, and it stands still while recalls run, until a recall needs the result. The preferences it finds are the same.

Stability: stable
