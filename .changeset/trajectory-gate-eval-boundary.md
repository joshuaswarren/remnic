---
"@remnic/core": patch
---

Add two internal modules. The trajectory evidence gate allows an edit to a procedure or skill memory only when enough successful tool runs in a bounded window support it, and restores the previous state if the edit fails. The eval contamination boundary drops eval and benchmark namespaces from a recall request, except registered ones requested by an eval harness. Nothing calls either module yet, so recall and memory edits behave as before.

Stability: stable
