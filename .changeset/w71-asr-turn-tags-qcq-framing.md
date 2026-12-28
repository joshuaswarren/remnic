---
"@remnic/core": patch
---

Two transfers from the Workbooks queue. (1) ASR turn provenance: a live speech-to-text bridge can now mark a turn `asrPartial` (a hypothesis that had not finalised) or `asrInterrupted` (barge-in, early key release, capture stopped mid-sentence) through the ingest options; both tags ride the buffer identity contract (copy, equality, identity key) and extraction drops such turns, so an aborted voice turn can no longer pollute long-term memory — an all-aborted buffer skips extraction entirely instead of calling the model. (2) Opt-in QCQ recall framing (per-call `qcq: true` on `recall` over MCP or HTTP, and on `deep_recall` over MCP; arXiv:2612.20740 §5.1): the recalled context and the rendered deep-recall answer state the query before the context and again after it, so a long context block cannot bury the question. Off unless the caller asks; default output is byte-identical.

Stability: stable
