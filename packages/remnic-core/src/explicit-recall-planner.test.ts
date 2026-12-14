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

    // Mode omitted: automatic planning decides, and the explicit-minimum
    // fallback applies when it would otherwise skip.
    await service.recall({ query: "ok", sessionKey: "explicit" });
    assert.equal(orchestrator.lastRecall.get("explicit")?.plannerMode, "minimal");

    // The before_prompt_build hook pins mode "auto" for implicit recalls:
    // never fall back there even with the flag on.
    await service.recall({ query: "ok", sessionKey: "hook", mode: "auto" });
    assert.equal(orchestrator.lastRecall.get("hook")?.plannerMode, "no_recall");
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("explicit recall skips minimal retrieval when the flag is off", async () => {
  const memoryDir = await mkdtemp(join(tmpdir(), "recall-explicit-off-"));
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
    recallExplicitMinimumEnabled: false,
    initGateTimeoutMs: 1,
  }));
  const service = new EngramAccessService(orchestrator);
  try {
    await service.recall({ query: "ok", sessionKey: "explicit-off" });
    assert.equal(orchestrator.lastRecall.get("explicit-off")?.plannerMode, "no_recall");
  } finally {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
