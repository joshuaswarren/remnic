---
"@remnic/core": minor
---

Stability: stable

Minimal MCP tool surface (Workbook #204 / Joshua #15541): new opt-in `mcpToolProfile` config (`"full"` default, backward compatible) and `--profile` flag on `engram access mcp-serve`. `"core"` advertises only the ten orthogonal verbs — recall, memory_store, memory_search, observe, entity_get, memory_timeline, memory_feedback, work_board, briefing, status — plus the `tools_discover` meta-tool, which returns the profile-hidden admin/rare tools with input schemas for progressive discovery. The profile shapes `tools/list` only: hidden tools stay callable under both naming forms, token-capability and namespace gates are unchanged, and `tools_discover` never reveals capability-denied tools.
