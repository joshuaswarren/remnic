import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";

test("explicit automatic recall reaches minimal retrieval while implicit and opted-out recalls skip it", async () => {
  const memoryDir = await mkdtemp(join(tmpdir(), "recall-explicit-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: memoryDir,
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    identityContinuityEnabled: false,
    transcriptEnabled: false,
    hourlySummariesEnabled: false,
    namespacesEnabled: false,
    recallPlannerEnabled: true,
    recallExplicitMinimumEnabled: true,
    initGateTimeoutMs: 1,
  }));
  assert.equal(parseConfig({}).recallExplicitMinimumEnabled, false);
  const service = new EngramAccessService(orchestrator);
  try {
    await orchestrator.recall("ok", "implicit");
    assert.equal(orchestrator.lastRecall.get("implicit")?.plannerMode, "no_recall");

    await service.recall({ query: "ok", sessionKey: "opted-out", mode: "no_recall" });
    assert.equal(orchestrator.lastRecall.get("opted-out")?.plannerMode, "no_recall");

    await service.recall({ query: "ok", sessionKey: "explicit", mode: "auto" });
    assert.equal(orchestrator.lastRecall.get("explicit")?.plannerMode, "minimal");
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
