---
"@remnic/core": patch
Stability: stable
---

The post-ready search sync no longer reaches into backend internals through `as any` casts. `SearchBackend` now declares the optional `lastUpdateFailedAtMs`, `resetUpdateThrottles()` and `markUnavailable()` members next to `lastUpdateRanAtMs`, every built-in backend implements `markUnavailable()`, and `QmdClient` is checked at compile time to provide all four, so renaming one of them is a type error instead of a silent skip. Runtime behavior is unchanged. Fixes #3697.
