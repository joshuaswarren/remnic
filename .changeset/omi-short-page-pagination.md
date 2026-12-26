---
"@remnic/connector-omi": patch
---

Stability: stable

Keep paging an Omi day when the Developer API returns a page shorter than the requested limit, or an empty one, while more conversations exist. The connector now follows the API's `X-Omi-Has-More`, `X-Omi-Next-Offset`, and `X-Omi-List-Truncated` response headers instead of treating any short page as the end of the list, so a day with enough transcript volume to hit the API's per-page read budget no longer syncs as only its most recent conversations. A page the API marks incomplete with no way to continue now fails the sync instead of replacing the stored day with a partial one. Responses without the headers keep the previous full-page behavior.
