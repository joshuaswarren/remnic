import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { Orchestrator } from "@remnic/core/orchestrator";
import { StorageManager } from "@remnic/core/storage";
import { rebuildMemoryProjection } from "@remnic/core/maintenance/rebuild-memory-projection";
import { parseConfig } from "../packages/remnic-core/src/config.ts";
import { buildProcedureRecallSection } from "../packages/remnic-core/src/procedural/procedure-recall.ts";
import { buildProcedureMarkdownBody } from "../packages/remnic-core/src/procedural/procedure-types.ts";

test("buildProcedureRecallSection returns ranked procedures on task-initiation prompts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-engram-procedure-recall-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const body = buildProcedureMarkdownBody([
      { order: 1, intent: "Run deploy checks for production gateway" },
      { order: 2, intent: "Push the release tag" },
    ]);
    const { id: id } = await storage.writeMemory(
      "procedure",
      `When you deploy the gateway\n\n${body}`,
      { source: "test", tags: ["deploy", "gateway"] },
    );

    const config = parseConfig({
      memoryDir: dir,
      workspaceDir: path.join(dir, "ws"),
      openaiApiKey: "test-key",
      procedural: { enabled: true, recallMaxProcedures: 2 },
    });

    const section = await buildProcedureRecallSection(
      storage,
      "Let's deploy the gateway to production today",
      config,
    );
    assert.ok(section);
    assert.match(section, /## Relevant procedures/);
    assert.match(section, new RegExp(id));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildProcedureRecallSection partitions tool-scoped procedures by connector", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-procedure-connector-partition-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const body = buildProcedureMarkdownBody([{ order: 1, intent: "Run deploy checks for production gateway" }]);
    const matching = await storage.writeMemory("procedure", `When you deploy the gateway with connector A\n\n${body}`, {
      source: "test",
      sourceConnector: "connector-a",
      toolScoped: true,
    });
    const foreign = await storage.writeMemory("procedure", `When you deploy the gateway with connector B\n\n${body}`, {
      source: "test",
      sourceConnector: "connector-b",
      toolScoped: true,
    });
    const portable = await storage.writeMemory("procedure", `When you deploy the gateway\n\n${body}`, { source: "test" });
    const config = parseConfig({
      memoryDir: dir,
      workspaceDir: path.join(dir, "ws"),
      openaiApiKey: "test-key",
      procedural: { enabled: true, recallMaxProcedures: 5 },
    });
    const section = await buildProcedureRecallSection(storage, "Let's deploy the gateway to production today", config, {
      partitionToolScoped: true,
      requestingConnector: "connector-a",
    });
    assert.ok(section);
    assert.match(section, new RegExp(matching.id));
    assert.match(section, new RegExp(portable.id));
    assert.doesNotMatch(section, new RegExp(foreign.id));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildProcedureRecallSection reads only procedures when the projection exists", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-procedure-indexed-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const write = async (steps: string): Promise<string> =>
      (await storage.writeMemory("procedure", `When you deploy the gateway\n\n${steps}`, { source: "test" })).id;
    const indexed = await write("Run the production deploy checks today");
    const archived = await write("Deploy the gateway to production by hand today");
    await storage.writeMemory("fact", "The gateway deploy to production is owned by the platform team today", {
      source: "test",
    });
    await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });
    const newer = await write("Push the production release tag today");
    const target = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === archived);
    assert.ok(target);
    await storage.archiveMemory(target);

    const spy = t.mock.method(StorageManager.prototype, "readAllMemories", async () => {
      throw new Error("a recall must not read the whole corpus to find procedures");
    });
    const config = parseConfig({
      memoryDir: dir,
      workspaceDir: path.join(dir, "ws"),
      openaiApiKey: "test-key",
      procedural: { enabled: true, recallMaxProcedures: 5 },
    });
    const injectedMemories: Array<{ id: string; path: string }> = [];
    const section = await buildProcedureRecallSection(storage, "Let's deploy the gateway to production today", config, {
      injectedMemories,
    });

    assert.ok(section);
    assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(
      injectedMemories.map((memory) => memory.id).sort(),
      [indexed, newer].sort(),
      "the indexed procedure and the one written since, not the archived one or the fact",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildProcedureRecallSection returns null when procedural.enabled is false", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-engram-procedure-recall-off-"));
  try {
    const storage = new StorageManager(dir);
    const config = parseConfig({
      memoryDir: dir,
      workspaceDir: path.join(dir, "ws"),
      openaiApiKey: "test-key",
      procedural: { enabled: false },
    });
    const section = await buildProcedureRecallSection(storage, "Let's deploy", config);
    assert.equal(section, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scope profile procedure recall merges procedures from later readable layers", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-engram-procedure-profile-"));
  try {
    const config = parseConfig({
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      namespacesEnabled: true,
      defaultNamespace: "default",
      sharedNamespace: "shared",
      namespacePolicies: [
        { name: "default", readPrincipals: ["default"], writePrincipals: ["default"] },
        { name: "shared", readPrincipals: ["default"], writePrincipals: ["default"] },
      ],
      defaultScopeProfile: "hosted",
      scopeProfiles: {
        hosted: {
          readOrder: ["userGlobal", "serverShared"],
          writeDefault: "userGlobal",
        },
      },
      procedural: { enabled: true, recallMaxProcedures: 2 },
      qmdEnabled: false,
      knowledgeIndexEnabled: false,
      identityContinuityEnabled: false,
      transcriptEnabled: false,
      injectQuestions: false,
      hourlySummariesEnabled: false,
      compoundingEnabled: false,
      recallPipeline: [
        { id: "procedure-recall", enabled: true },
      ],
    });
    const orchestrator = new Orchestrator(config) as any;
    const sharedStorage = await orchestrator.getStorage("shared");
    await sharedStorage.ensureDirectories();
    const body = buildProcedureMarkdownBody([
      { order: 1, intent: "Run deploy checks for production gateway" },
      { order: 2, intent: "Push the release tag" },
    ]);
    const { id: id } = await sharedStorage.writeMemory(
      "procedure",
      `When you deploy the gateway\n\n${body}`,
      { source: "test", tags: ["deploy", "gateway"] },
    );

    const context = await orchestrator.recallInternal(
      "Let's deploy the gateway to production today",
      "default",
    );

    assert.match(context, /## Relevant procedures/);
    assert.match(context, new RegExp(id));
  } finally {
    await rm(memoryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
