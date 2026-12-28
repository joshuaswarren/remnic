---
"@remnic/core": patch
---

A Codex request that runs past the caller's deadline reports its timeout again instead of returning an empty result. The provider recognized the deadline by the wording of an error message, and that wording had changed. It now checks the error's type, and it reports the timeout before it deletes the request's temporary folder.

Stability: stable
