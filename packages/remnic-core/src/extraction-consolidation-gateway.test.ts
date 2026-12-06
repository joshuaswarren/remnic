import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { ExtractionEngine } from "./extraction.js";
import type { StructuredParseResult } from "./fallback-llm.js";
import { log } from "./logger.js";
import type { MemoryFile } from "./types.js";

// #3729: the gateway consolidation route must send the same JSON response
// contract as the local and direct routes, and a gateway parse failure must
// surface as itself — not as a misleading "no OpenAI API key" warning.
const MEMORY: MemoryFile = {
  path: "/synthetic/mem.md",
  frontmatter: {
    id: "synthetic-mem",
    category: "fact",
    created: "2026-04-10T01:00:00.000Z",
    updated: "2026-04-10T02:00:00.000Z",
    source: "test",
    confidence: 0.9,
    confidenceTier: "explicit",
    tags: [],
  },
  content: "The observatory changed its opening time to 21:00.",
};

type Messages = Array<{ role: string; content: string }>;

function engineWithGateway(detailedResult: StructuredParseResult<object>) {
  const engine = new ExtractionEngine(parseConfig({ modelSource: "gateway", openaiApiKey: false }));
  const calls: Messages[] = [];
  assert.equal(
    Reflect.set(engine, "fallbackLlm", {
      async parseWithSchemaDetailed(messages: Messages) {
        calls.push(messages);
        return detailedResult;
      },
    }),
    true,
  );
  return { engine, calls };
}

test("consolidation gateway route carries the items response contract", async () => {
  const { engine, calls } = engineWithGateway({ result: { items: [], profileUpdates: [], entityUpdates: [] }, modelUsed: "fixture-gw" });
  await engine.consolidate([MEMORY], [], "(empty profile)");
  assert.equal(calls.length, 1);
  const user = calls[0].find((m) => m.role === "user");
  assert.ok(user?.content.includes('"items"'), "gateway user message must carry the consolidation items schema");
});

test("profile and identity consolidation gateway routes carry their response contracts", async () => {
  const profile = engineWithGateway({ result: { consolidatedProfile: "# p", removedCount: 0, summary: "s" }, modelUsed: "fixture-gw" });
  await profile.engine.consolidateProfile("## old profile\nlikes tea", 10);
  assert.ok(profile.calls[0].some((m) => m.content.includes('"consolidatedProfile"')), "profile gateway route must carry the schema");

  const identity = engineWithGateway({ result: { learnedPatterns: ["p"], summary: "s" }, modelUsed: "fixture-gw" });
  await identity.engine.consolidateIdentity("## Reflection\nlearned things", "## Reflection");
  assert.ok(identity.calls[0].some((m) => m.content.includes('"learnedPatterns"')), "identity gateway route must carry the schema");
});

test("gateway parser failure is surfaced, not masked as a missing direct key", async () => {
  const { engine } = engineWithGateway({ result: null, failureReason: "schema_rejection", attemptedModel: "gw-model", errorClass: "schema_rejection" });
  const warnings: string[] = [];
  const originalWarn = log.warn;
  log.warn = (msg: string) => { warnings.push(msg); };
  try {
    await engine.consolidate([MEMORY], [], "");
  } finally {
    log.warn = originalWarn;
  }
  assert.ok(warnings.some((w) => w.includes("schema_rejection")), `expected schema_rejection surfaced, got: ${warnings.join(" | ")}`);
  assert.ok(!warnings.some((w) => w.includes("no OpenAI API key")), `missing-key warn must not mask the gateway failure: ${warnings.join(" | ")}`);
});
