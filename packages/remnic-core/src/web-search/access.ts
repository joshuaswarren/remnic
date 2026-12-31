import { z } from "zod";

import { defineOperation } from "../access-boundary.js";

import { type WebSearchResponse, runWebSearch } from "./index.js";

const domains = z.array(z.string().trim().min(1).max(253)).max(50).optional();

const webSearchSchema = z
  .object({
    query: z.string().trim().min(1).max(2000),
    limit: z.number().int().min(1).max(25).optional(),
    includeDomains: domains,
    excludeDomains: domains,
  })
  .strict();

export const webSearchOperation = defineOperation<z.infer<typeof webSearchSchema>, { result: WebSearchResponse }>({
  name: "web_search",
  description: "Search the live web with the configured provider (Exa by default).",
  schema: webSearchSchema,
  fleetWide: true,
  handler: async (input, ctx) => ({
    result: await runWebSearch(ctx.service.configRef.webSearch, {
      ...input,
      signal: ctx.abortSignal,
    }),
  }),
});
