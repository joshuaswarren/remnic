---
"@remnic/core": patch
---

Stability: stable

Recall packets carry a deterministic advisory `evidenceConfidence` block (issue #17819 PR-B2, WB #377 T-MEM transfer): `C_evd = 0.30*c_gnd + 0.30*c_cov + 0.25*c_rank + 0.15*c_st` over the packet's own evidence — grounded share of finite final scores, coverage against the applied result limit, head-vs-tail score discrimination, and corpus-version stability — banded `high`/`guarded`/`low` at 0.75/0.45. Any out-of-bounds or non-finite signal fails closed to `ok:false`, score 0, band low. Advisory only; it never gates the payload.
