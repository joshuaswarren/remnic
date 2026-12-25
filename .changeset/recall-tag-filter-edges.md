---
"@remnic/core": patch
---

Add unit tests for the recall tag filter (recall-tag-filter.ts, issue #689, no prior direct test): parseTagMatch coercion (valid modes, trimming, blank-after-trim is not-asked, non-strings and invalid values throw naming the allowed values), normalizeTags cleanup (trim, drop non-strings and empties, dedupe, undefined when nothing usable), evaluateTagFilter semantics (no filter admits everything, any as the default when tagMatch is left out, all demands every tag, missing candidate tags admit nothing, case-sensitive exact match), and applyTagFilter pass-through with null trace plus the considered/admitted trace with its reason line. Tests only; no runtime behavior changes.

Stability: stable
