---
"@remnic/core": patch
---

The `ExtractionPersistCoordinator.persistExtraction` declaration now lists its parameters. It was typed from the private `persistExtractionPass` member, which the emitted `.d.ts` leaves untyped, so a consumer of the declarations saw the parameters as `never` and even a correctly typed call failed to compile. No runtime behavior change. Refs #3395.

Stability: stable
