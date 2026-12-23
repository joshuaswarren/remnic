---
"@remnic/core": patch
---

The content hash rebuild at startup now stands still while a recall is being answered. On a large store it hashed every memory in one go right after the server began to accept connections, and the first recall waited for it. A memory archived while the rebuild runs no longer comes back into the index.

Stability: stable
