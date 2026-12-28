---
"@remnic/core": patch
---

Add unit tests for the contradiction resolution verb gates (issue #2371): the surface gate accepts exactly the verbs of the two review-item kinds; an unknown verb throws naming what arrived; a pair the queue does not hold, a pair that already settled, and a cross-kind verb are soft answers that touch nothing (empty affectedIds, the reason in the message, the settled verb echoed); a namespaced pair refuses to run without the namespace storage; a pair id that tries to leave the review dir is refused outright; a needs-more-context pair stays actionable. Tests only; no runtime behavior changes.

Stability: stable
