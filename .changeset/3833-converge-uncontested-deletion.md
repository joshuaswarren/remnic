---
"@remnic/core": patch
---

`converge` no longer stops every cycle on an uncontested deletion. Under the default `newest-wins` policy a delete the other daemon never contested (it still holds the digest the last converged run agreed on) now propagates to the survivor instead of parking the pair at `stopped_unresolved_conflicts` with nothing moved. The deleting side must name the path in its recorded deletion revisions (`.offline-sync/deletion-revisions.v1.json`, served to a peer in its snapshot); a path removed outside storage, or omitted by an exclude, has no record and still stops the cycle as unresolved. `manual` still leaves it to an operator, and delete-versus-modify still needs a deletion timestamp. The recorded time now rides along on both delete applies, so a daemon that receives the deletion can relay it onward.

Stability: stable
