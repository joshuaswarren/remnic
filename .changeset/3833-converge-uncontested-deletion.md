---
"@remnic/core": patch
---

`converge` no longer stops every cycle on an uncontested deletion. Under the default `newest-wins` policy a delete the other daemon never contested (it still holds the digest the last converged run agreed on) now propagates to the survivor instead of parking the pair at `stopped_unresolved_conflicts` with nothing moved. `manual` still leaves it to an operator, and delete-versus-modify still needs a deletion timestamp.

Stability: stable
