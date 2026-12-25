/** The arguments `memory_store` and `suggestion_submit` share, apart from the git context fields. */
import { KnowledgeKindSchema } from "./knowledge-record.js";

export const MEMORY_WRITE_MCP_PROPS = {
  schemaVersion: { type: "number" },
  idempotencyKey: { type: "string" },
  dryRun: { type: "boolean" },
  sessionKey: { type: "string" },
  content: { type: "string" },
  category: { type: "string" },
  confidence: { type: "number" },
  namespace: { type: "string" },
  tags: { type: "array", items: { type: "string" } },
  entityRef: { type: "string" },
  ttl: { type: "string" },
  sourceReason: { type: "string" },
  knowledge: {
    type: "string",
    enum: KnowledgeKindSchema.options,
    description:
      "Store content as a checked claim. know_fact: you confirmed it. know_fail: you ruled it out, so nobody tries it again. Requires evidence. Omit it for anything you did not check.",
  },
  evidence: {
    type: "string",
    description: "How the claim was confirmed or ruled out: the command and its output, or the source and its words.",
  },
};

/** Every argument the two tools accept over MCP. Any other is refused. */
export const MEMORY_WRITE_MCP_KEYS = [...Object.keys(MEMORY_WRITE_MCP_PROPS), "cwd", "projectTag"];
