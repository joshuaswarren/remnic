---
"@remnic/core": patch
---

Add unit tests for the recall contradiction-alert bridge (recall-contradiction-alerts.ts, 288 lines, no prior direct test): in-batch live-conflict detection polarity/subject/overlap gates, supersession-linked disqualification, non-active and superseded skips, row-position fallback ids, the three-alert cap; queue alerts filtered to contradicts/needs-user pairs the recall touched (by recalled id or two query-token overlaps), savedPairs replacing the queue read inside the memoryDir branch, fail-open on a broken queue read, queue-before-live budget and the sorted-pair-key dedupe, confidence-descending sort with id tie-break; the rendered section format and the enabled/asOfMs gate. Tests only; no runtime behavior changes.

Stability: stable
