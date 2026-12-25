---
"@remnic/core": patch
---

The continuity MCP tools now enforce the input schema they advertise and say which field was wrong. `continuity_loop_add_or_update` refused an unlisted `cadence` or `status`, an empty `id`, `purpose` or `killCondition`, and an unparseable `lastReviewed` only as `internal error`, and it saved a loop with `cadence: weekly` and `status: active` when those required fields were missing. `continuity_loop_review`, `continuity_incident_list` and `continuity_audit_generate` ignored an unlisted `status`, `state` or `period` and carried on with a default, and a `reviewedAt` that was not a date was replaced with the current time. Each of these is now refused with the field name and, for a fixed set, the accepted values. A client that omitted `cadence` or `status` when saving a loop must now send them.

Stability: stable
