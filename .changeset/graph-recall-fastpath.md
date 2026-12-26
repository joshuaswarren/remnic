---
"@remnic/core": patch
---

Graph recall now scans each memory body for citations once instead of twice. `extractGraphEdges` reads only the agent field from each citation during the entity-claim pre-scan and reuses the agent IDs in the authored-by pass. Citations stay indexed by input position, so records sharing an ID still keep their own citations.

Stability: stable
