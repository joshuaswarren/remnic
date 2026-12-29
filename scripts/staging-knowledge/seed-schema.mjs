import { z } from "zod";

const IdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

const SeedRecordSchema = z
  .object({
    fixtureId: IdentifierSchema,
    namespace: IdentifierSchema,
    category: z.literal("fact"),
    content: z.string().trim().min(1).max(2000),
    query: z.string().trim().min(1).max(200),
    expect: z.string().trim().min(1).max(200),
  })
  .strict()
  .superRefine((record, context) => {
    if (!record.content.includes(record.expect)) {
      context.addIssue({
        code: "custom",
        message: `record ${record.fixtureId}: "expect" must be a substring of "content"`,
      });
    }
  });

export const StagingKnowledgeSeedFixtureSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.string().optional(),
    records: z.array(SeedRecordSchema).min(1).max(50),
  })
  .strict()
  .superRefine((fixture, context) => {
    const ids = fixture.records.map((record) => record.fixtureId);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({ code: "custom", message: "fixture IDs must be unique" });
    }
    const namespaces = new Set(fixture.records.map((record) => record.namespace));
    if (namespaces.size < 2) {
      context.addIssue({
        code: "custom",
        message: "fixture must span at least 2 repo scopes (namespaces)",
      });
    }
  });

export const MemoryStoreWriteResponseSchema = z.object({
  memoryId: z.string().min(1),
  status: z.string().optional(),
});

export const MemorySearchResultSchema = z.object({
  path: z.string(),
  score: z.number(),
  snippet: z.string().optional().default(""),
  namespace: z.string().optional(),
});

export const MemorySearchResponseSchema = z.object({
  results: z.array(MemorySearchResultSchema),
  count: z.number().optional(),
});

export const ErrorBodySchema = z.object({
  code: z.string().optional(),
  error: z.string().optional(),
});
