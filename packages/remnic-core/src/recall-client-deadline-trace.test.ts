/**
 * recall-client-deadline-trace.test.ts — issue #3499.
 *
 * Pins the client-visible deadline + trace-ID contract on the explicit
 * `engram.recall` tool route:
 *   - tools/list advertises `deadlineMs` and `traceId`, and tools/call
 *     forwards both verbatim to the access service (the merged deadline
 *     clamp is unreachable while the schema omits the property);
 *   - `recallRequestSchema` accepts both fields and rejects a `traceId`
 *     that could inject control characters into log lines;
 *   - a caller-supplied `traceId` becomes the snapshot's `traceId` so the
 *     response echoes the ID the client logged before dispatch, while an
 *     unsupplied recall keeps the derived 16-hex ID.
 */

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import test from "node:test";

import { recallRequestSchema } from "./access-schema.js";
import { recordEvalShadowRecall } from "./evals.js";
import { EngramMcpServer } from "./access-mcp.js";
import type { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";
import type { PluginConfig } from "./types.js";

type ToolArgs = { [key: string]: string | number | boolean };

function makeToolRequest(name: string, args: ToolArgs) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

type ToolListing = {
  name: string;
  inputSchema: { properties?: { deadlineMs?: unknown; traceId?: unknown } };
};

test("#3499: tools/list advertises deadlineMs and traceId on engram.recall", async () => {
  // SAFETY: tools/list never reaches the service; the empty stub is unreachable.
  const server = new EngramMcpServer(Object.assign({} as EngramAccessService, {}));
  const response = await server.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  // SAFETY: a tools/list response always resolves to the JSON-RPC result
  // envelope; only the tool name + advertised properties are asserted.
  const tools = (response as { result?: { tools?: ToolListing[] } }).result?.tools ?? [];
  const recall = tools.find((tool) => tool.name === "engram.recall");
  assert.ok(recall, "engram.recall is listed");
  assert.ok(recall.inputSchema.properties?.deadlineMs, "deadlineMs is advertised");
  assert.ok(recall.inputSchema.properties?.traceId, "traceId is advertised");
});

test("#3499: tools/call engram.recall forwards deadlineMs and traceId to the service", async () => {
  let received: ToolArgs | undefined;
  // SAFETY: the stub implements only recall; every other MCP dispatch path
  // is unreachable in this test.
  const service = Object.assign({} as EngramAccessService, {
    recall: async (args: ToolArgs) => {
      received = args;
      return { context: "", results: [], count: 0, memoryIds: [], fallbackUsed: false, sourcesUsed: [], traceId: args.traceId };
    },
  });
  const server = new EngramMcpServer(service);

  const response = await server.handleRequest(
    makeToolRequest("engram.recall", {
      query: "cold-start recall",
      sessionKey: "pi:session",
      deadlineMs: 55_000,
      traceId: "lane-8z:attempt-2",
    }),
    {},
  );

  assert.equal(received?.deadlineMs, 55_000);
  assert.equal(received?.traceId, "lane-8z:attempt-2");
  // SAFETY: a tools/call response always resolves to the JSON-RPC result
  // envelope; only structuredContent.traceId is asserted.
  const result = (response as { result?: { structuredContent?: { traceId?: string } } }).result;
  assert.equal(
    result?.structuredContent?.traceId,
    "lane-8z:attempt-2",
    "caller traceId echoes on the response",
  );
});

test("#3499: recallRequestSchema accepts deadline + traceId and rejects injectable traceIds", () => {
  const ok = recallRequestSchema.safeParse({
    query: "q",
    deadlineMs: 42_000,
    traceId: "client:req-7.1",
  });
  assert.equal(ok.success, true);

  for (const traceId of ["has space", "newline\ninject", "x".repeat(129), ""]) {
    const bad = recallRequestSchema.safeParse({ query: "q", traceId });
    assert.equal(bad.success, false, `traceId ${JSON.stringify(traceId)} rejected`);
  }
});

async function makeOrchestrator(): Promise<{ orchestrator: Orchestrator; memoryDir: string }> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-3499-trace-"));
  // SAFETY: same minimal-config fixture shape as irc-preference-recall.test.ts;
  // parseConfig fills every unset field with its default.
  const config = parseConfig({
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    multiGraphMemoryEnabled: false,
    entityGraphEnabled: false,
    timeGraphEnabled: false,
    causalGraphEnabled: false,
    extractionJudgeEnabled: false,
    contradictionDetectionEnabled: false,
    chunkingEnabled: false,
    extractionMinChars: 0,
    extractionMinImportanceLevel: "trivial",
    inlineSourceAttributionEnabled: false,
    initGateTimeoutMs: 200,
  } as Partial<PluginConfig>);
  return { orchestrator: new Orchestrator(config), memoryDir };
}

test("#3499: a caller-supplied traceId becomes the snapshot traceId", async () => {
  const { orchestrator, memoryDir } = await makeOrchestrator();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await storage.writeMemory("preference", "The user prefers vim keybindings.", { source: "test" });

    await orchestrator.recall("editor preferences", "sess-trace", { traceId: "lane-8z:attempt-2" });
    assert.equal(
      orchestrator.lastRecall.get("sess-trace")?.traceId,
      "lane-8z:attempt-2",
      "caller ID is pinned on the snapshot the response echoes",
    );

    await orchestrator.recall("editor preferences again", "sess-derived");
    assert.match(
      orchestrator.lastRecall.get("sess-derived")?.traceId ?? "",
      /^[0-9a-f]{16}$/,
      "unsupplied recalls keep the derived 16-hex ID",
    );
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("#3499: shadow-eval filenames are hash-derived, safe for special-char caller traceIds", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-shadow-"));
  try {
    // A caller traceId like "lane-8z:attempt-2" is valid per the request
    // schema but carries ':' — unsafe as a filename on some filesystems.
    const recordTraceId = "lane-8z:attempt.2-1765123456789";
    const targetPath = await recordEvalShadowRecall({
      memoryDir,
      record: {
        schemaVersion: 1,
        traceId: recordTraceId,
        recordedAt: "2026-12-06T17:55:00.000Z",
        sessionKey: "sess-shadow",
        promptHash: "a".repeat(16),
        promptLength: 24,
        retrievalQueryHash: "b".repeat(16),
        retrievalQueryLength: 30,
        recallMode: "full",
        recallResultLimit: 5,
        source: "hot_qmd",
        recalledMemoryCount: 2,
        injected: true,
        contextChars: 400,
        memoryIds: [],
        durationMs: 1234,
      },
    });

    const fileName = path.basename(targetPath);
    assert.match(fileName, /^[0-9a-f]{24}\.json$/, "filename is a hex hash, not the raw caller ID");
    assert.equal(
      fileName,
      `${createHash("sha256").update(recordTraceId).digest("hex").slice(0, 24)}.json`,
      "the filename deterministically derives from the record traceId",
    );

    // The raw caller-bearing ID stays in the JSON payload for correlation.
    // SAFETY: recordEvalShadowRecall writes the validated record verbatim;
    // traceId is a required string field of that record.
    const payload = JSON.parse(await readFile(targetPath, "utf-8")) as { traceId: string };
    assert.equal(payload.traceId, recordTraceId);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
