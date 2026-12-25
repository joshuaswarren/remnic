---
"@remnic/core": patch
---

The user profile no longer loses new bullets.

- Bullets written in Russian, Japanese, Arabic and other non-Latin scripts are kept. Before, the duplicate check ignored those letters, so after the first such bullet every later one was dropped without a message.
- A reversed preference is saved. "No longer prefers dark mode in every editor" was dropped as a duplicate of "Prefers dark mode in every editor". Now only the same text counts as a duplicate, and profile consolidation merges near-duplicates.

Procedure library maintenance no longer merges unrelated procedures written in a non-Latin script.

Bullets that were dropped before are not restored.

Stability: stable
