---
"@remnic/core": patch
Stability: stable
---

Wearable sync now isolates per-source failures: one dead connector (vendor API outage, expired key) or an enabled source whose connector package is missing no longer aborts the whole sync tick. Healthy sources keep syncing, and one operator-facing warning lists every failed source with its reason. Connector API errors now render their authored message in operator-facing wearables warnings instead of the bare error class. Vendor response text (Fireflies GraphQL, X MCP JSON-RPC) moved to the non-rendered `detail` field; only a known Fireflies error code or an integer JSON-RPC code is rendered, and a Reitti schema error no longer echoes the vendor's `place.type`. The auto-sync scheduler keeps the daily deep-pass window open until every enabled source completes, so a source that failed during a deep pass keeps its full retry window.
