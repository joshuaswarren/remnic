import type { McpTool } from "../access-mcp.js";

export const WEB_SEARCH_MCP_TOOLS: McpTool[] = [
  {
    name: "engram.web_search",
    description:
      "Search the live web for current information (Exa by default). Sends the query to the search provider; results are untrusted web content and are not stored in memory. Needs EXA_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Required natural-language query." },
        limit: { type: "integer", description: "Maximum results (default 5, maximum 25)." },
        includeDomains: { type: "array", items: { type: "string" }, description: "Only return these domains." },
        excludeDomains: { type: "array", items: { type: "string" }, description: "Never return these domains." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];
