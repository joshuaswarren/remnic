---
"@remnic/core": minor
"@joshuaswarren/openclaw-engram": patch
"@remnic/plugin-openclaw": patch
---

MCP tool surface now defaults to the 17-tool `core` preset (Workbook #245): `mcpToolProfile` resolves to `"core"` when unset, so `tools/list` advertises the high-frequency verbs plus `tools_discover` instead of the full registered surface. Operators opt back into the complete list with `mcpToolProfile: "full"`, `REMNIC_MCP_TOOL_PROFILE=full` / `ENGRAM_MCP_TOOL_PROFILE=full`, or `openclaw engram access mcp-serve --profile full`; explicit config beats env, and profile-hidden tools remain callable under both naming forms.

Stability: stable
