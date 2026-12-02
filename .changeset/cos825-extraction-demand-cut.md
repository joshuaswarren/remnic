---
"@remnic/core": minor
"@remnic/cli": minor
"@remnic/plugin-openclaw": minor
Stability: alpha
Flag: extractionOversizeSkipEnabled
---

COS-825 extraction demand cut. `extractionOversizeSkipEnabled` (default false), `extractionOversizeMaxChars` (default 6000, data-derived: >6000 chars was 6.4% of sampled observe turns carrying 47.6% of characters, and `extractionCallMaxChars` truncates there anyway) and `extractionOversizeSampleRate` (default 0, deterministic per-turn hash sampling) exclude oversized observe-capture turns from LLM extraction admission; transcript storage is untouched and every skip is appended to a durable replay log `state/extraction-skipped/YYYY-MM-DD.jsonl` with a `remnic extraction replay-skipped --date YYYY-MM-DD` command to re-ingest them. `hourlySummaryIntervalHours` (default 1) steps the auto-registered hourly-summary cron (e.g. `M */4 * * *`) and widens the summarizer window to the whole interval; the reconciler updates an existing auto-registered schedule without touching foreign customized ones. Both features default to pre-COS-825 behavior.
