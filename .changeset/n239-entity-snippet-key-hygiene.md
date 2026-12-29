---
"@remnic/core": patch
---

Stability: stable

Entity snippet key-before-value hygiene: structured-section facts in entity answer hints now render `"<section title>: <fact>"` and unattributed timeline/fact bullets render `"<entity name>: <fact>"`, so no bare value floats without its key once a snippet line is read outside its `- target:` context. Facts that already open with the key or already name the entity (name or alias, token-boundary checked) are left untouched — keys are never doubled.
