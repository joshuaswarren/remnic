import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import {
  collectNativeKnowledgeChunks,
  resolveOpenClawWorkspaceStatePath,
  searchNativeKnowledge,
  type NativeKnowledgeChunk,
} from "@remnic/core/native-knowledge";
import type { NativeKnowledgeConfig } from "@remnic/core/types";

function baseConfig(): NativeKnowledgeConfig {
  return {
    enabled: true,
    includeFiles: ["IDENTITY.md"],
    maxChunkChars: 400,
    maxResults: 6,
    maxChars: 2400,
    stateDir: "state/native-knowledge",
    obsidianVaults: [],
    openclawWorkspace: {
      enabled: true,
      bootstrapFiles: ["IDENTITY.md", "USER.md"],
      handoffGlobs: ["handoffs/**/*.md"],
      dailySummaryGlobs: ["summaries/**/*.md"],
      automationNoteGlobs: ["automation/**/*.md"],
      workspaceDocGlobs: ["docs/**/*.md"],
      excludeGlobs: ["node_modules/**", ".git/**"],
      sharedSafeGlobs: ["automation/shared/**/*.md"],
    },
  };
}

test("openclaw workspace adapter syncs metadata, dedupes bootstrap files, and tombstones deletions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-workspace-"));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(memoryDir, { recursive: true });
  await mkdir(path.join(workspaceDir, "handoffs"), { recursive: true });
  await mkdir(path.join(workspaceDir, "summaries"), { recursive: true });
  await mkdir(path.join(workspaceDir, "automation", "shared"), { recursive: true });
  await mkdir(path.join(workspaceDir, "docs"), { recursive: true });

  await writeFile(
    path.join(workspaceDir, "IDENTITY.md"),
    [
      "---",
      "privacyClass: private",
      "---",
      "# Identity",
      "",
      "Prefers concise responses.",
      "",
    ].join("\n"),
    "utf-8",
  );
  await writeFile(
    path.join(workspaceDir, "handoffs", "api-rollout.md"),
    [
      "---",
      "sessionKey: agent:main",
      "workflowKey: roadmap",
      "author: Codex",
      "agent: engram-worker",
      "date: 2026-03-09",
      "---",
      "# API Rollout Handoff",
      "",
      "- Next: verify the replay job before merge.",
      "",
    ].join("\n"),
    "utf-8",
  );
  await writeFile(
    path.join(workspaceDir, "summaries", "daily-summary-2026-03-08.md"),
    "# Daily Summary\n\nThe release checklist was updated for the March 8 ship.\n",
    "utf-8",
  );
  await writeFile(
    path.join(workspaceDir, "automation", "shared", "status.md"),
    [
      "---",
      "workflowKey: review-loop",
      "agent: automation-bot",
      "---",
      "# Automation Status",
      "",
      "The automation monitor is watching the replay job.",
      "",
    ].join("\n"),
    "utf-8",
  );
  await writeFile(
    path.join(workspaceDir, "docs", "playbook.md"),
    "# Playbook\n\nAlways verify the replay job before cutover.\n",
    "utf-8",
  );

  const config = baseConfig();
  let chunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });

  assert.equal(chunks.filter((chunk) => chunk.sourcePath === "IDENTITY.md").length, 1);

  const bootstrap = chunks.find((chunk) => chunk.sourceKind === "bootstrap_doc" && chunk.sourcePath === "IDENTITY.md");
  const handoff = chunks.find((chunk) => chunk.sourceKind === "handoff");
  const dailySummary = chunks.find((chunk) => chunk.sourceKind === "daily_summary");
  const automation = chunks.find((chunk) => chunk.sourceKind === "automation_note");
  const workspaceDoc = chunks.find((chunk) => chunk.sourceKind === "workspace_doc" && chunk.sourcePath === "docs/playbook.md");

  assert.equal(bootstrap?.title, "Identity");
  assert.equal(handoff?.derivedDate, "2026-03-09");
  assert.equal(handoff?.sessionKey, "agent:main");
  assert.equal(handoff?.workflowKey, "roadmap");
  assert.equal(handoff?.author, "Codex");
  assert.equal(handoff?.agent, "engram-worker");
  assert.equal(dailySummary?.derivedDate, "2026-03-08");
  assert.equal(automation?.privacyClass, "shared_safe");
  assert.equal(automation?.workflowKey, "review-loop");
  assert.equal(automation?.agent, "automation-bot");
  assert.equal(workspaceDoc?.sourcePath, "docs/playbook.md");

  const statePath = resolveOpenClawWorkspaceStatePath(memoryDir, config);
  const firstState = JSON.parse(await readFile(statePath, "utf-8")) as {
    files: Record<string, { deleted: boolean; sourceKind: string }>;
  };
  assert.equal(firstState.files["handoffs/api-rollout.md"]?.deleted, false);
  assert.equal(firstState.files["handoffs/api-rollout.md"]?.sourceKind, "handoff");

  await rm(path.join(workspaceDir, "handoffs", "api-rollout.md"));
  chunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });

  assert.equal(chunks.some((chunk) => chunk.sourcePath === "handoffs/api-rollout.md"), false);

  const secondState = JSON.parse(await readFile(statePath, "utf-8")) as {
    files: Record<string, { deleted: boolean; deletedAt?: string }>;
  };
  assert.equal(secondState.files["handoffs/api-rollout.md"]?.deleted, true);
  assert.match(secondState.files["handoffs/api-rollout.md"]?.deletedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);

  const excludedConfig = baseConfig();
  excludedConfig.openclawWorkspace!.excludeGlobs = ["IDENTITY.md", "node_modules/**"];
  const excludedChunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config: excludedConfig,
    defaultNamespace: "default",
  });
  assert.equal(excludedChunks.some((chunk) => chunk.sourcePath === "IDENTITY.md"), false);

  const reclassifiedConfig = baseConfig();
  reclassifiedConfig.openclawWorkspace!.sharedSafeGlobs = [];
  const reclassifiedChunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config: reclassifiedConfig,
    defaultNamespace: "default",
  });
  const reclassifiedAutomation = reclassifiedChunks.find((chunk) => chunk.sourcePath === "automation/shared/status.md");
  assert.equal(reclassifiedAutomation?.privacyClass, undefined);
});

test("searchNativeKnowledge favors handoffs for in-progress work queries", () => {
  const chunks: NativeKnowledgeChunk[] = [
    {
      chunkId: "workspace:1",
      sourcePath: "docs/playbook.md",
      title: "Playbook",
      sourceKind: "workspace_doc",
      startLine: 1,
      endLine: 2,
      content: "Verify the replay job before cutover.",
    },
    {
      chunkId: "automation:1",
      sourcePath: "automation/status.md",
      title: "Automation Status",
      sourceKind: "automation_note",
      startLine: 1,
      endLine: 2,
      content: "Automation is watching the replay job before cutover.",
      workflowKey: "review-loop",
      agent: "automation-bot",
    },
    {
      chunkId: "handoff:1",
      sourcePath: "handoffs/api-rollout.md",
      title: "API Rollout Handoff",
      sourceKind: "handoff",
      startLine: 1,
      endLine: 3,
      content: "Next step: verify the replay job before merge.",
      derivedDate: "2026-03-09",
      sessionKey: "agent:main",
      workflowKey: "roadmap",
    },
  ];

  const results = searchNativeKnowledge({
    query: "what is the next step before merge for the replay job?",
    chunks,
    maxResults: 3,
  });

  assert.equal(results[0]?.sourceKind, "handoff");
  assert.equal(results[0]?.sourcePath, "handoffs/api-rollout.md");
});

test("openclaw workspace adapter respects recall namespace filtering", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-workspace-namespace-"));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(memoryDir, { recursive: true });
  await mkdir(path.join(workspaceDir, "handoffs"), { recursive: true });
  await writeFile(
    path.join(workspaceDir, "handoffs", "shared.md"),
    [
      "---",
      "namespace: shared",
      "---",
      "# Shared Handoff",
      "",
      "Shared rollout notes.",
      "",
    ].join("\n"),
    "utf-8",
  );

  const config = baseConfig();
  config.includeFiles = [];
  const hiddenChunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    recallNamespaces: ["personal"],
    defaultNamespace: "default",
  });
  assert.equal(hiddenChunks.some((chunk) => chunk.sourcePath === "handoffs/shared.md"), false);

  const visibleChunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    recallNamespaces: ["shared"],
    defaultNamespace: "default",
  });
  assert.equal(visibleChunks.some((chunk) => chunk.sourcePath === "handoffs/shared.md"), true);
});

test("openclaw workspace adapter excludes private chunks from shared recall scopes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-workspace-private-"));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(memoryDir, { recursive: true });
  await mkdir(path.join(workspaceDir, "automation", "shared"), { recursive: true });

  await writeFile(
    path.join(workspaceDir, "IDENTITY.md"),
    [
      "---",
      "privacyClass: private",
      "---",
      "# Identity",
      "",
      "Private operator note.",
      "",
    ].join("\n"),
    "utf-8",
  );
  await writeFile(
    path.join(workspaceDir, "automation", "shared", "status.md"),
    "# Automation Status\n\nShared monitor note.\n",
    "utf-8",
  );

  const chunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config: baseConfig(),
    recallNamespaces: ["shared"],
    defaultNamespace: "default",
  });

  assert.equal(chunks.some((chunk) => chunk.sourcePath === "IDENTITY.md"), false);
  assert.equal(chunks.some((chunk) => chunk.sourcePath === "automation/shared/status.md"), true);
});

test("collectNativeKnowledgeChunks keeps bootstrap files in includeFiles when the workspace adapter cannot run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-workspace-bootstrap-fallback-"));
  const workspaceDir = path.join(root, "workspace");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    path.join(workspaceDir, "IDENTITY.md"),
    "# Identity\n\nBootstrap context should still load through includeFiles.\n",
    "utf-8",
  );

  const config = baseConfig();
  const chunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    config,
    defaultNamespace: "default",
  });

  assert.equal(chunks.some((chunk) => chunk.sourcePath === "IDENTITY.md"), true);
  assert.equal(chunks.some((chunk) => chunk.sourceKind === "bootstrap_doc"), false);
});

test("recall mode serves persisted state without walking a large workspace (issue #4193)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-recall-"));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(memoryDir, { recursive: true });
  await mkdir(path.join(workspaceDir, "handoffs"), { recursive: true });
  await mkdir(path.join(workspaceDir, "repos", "big", "node_modules", "leftpad"), { recursive: true });

  await writeFile(path.join(workspaceDir, "handoffs", "warm.md"), [
    "---",
    "sessionKey: agent:main",
    "---",
    "",
    "Warm the state before measuring recall.",
  ].join("\n"), "utf-8");
  // Noise a walker would pay for; excluded trees must never be listed, and
  // non-matching .md files must not enter candidates.
  await writeFile(path.join(workspaceDir, "repos", "big", "README.md"), "unrelated", "utf-8");

  const config = baseConfig();
  config.openclawWorkspace!.refreshAfterMs = 60_000;

  const warm = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.ok(warm.some((chunk) => chunk.sourcePath === "handoffs/warm.md"));

  // Diverge: the workspace changes under recall's feet. Recall mode must
  // still return the persisted chunk without walking, and the new file must
  // NOT appear until a background refresh lands.
  await writeFile(path.join(workspaceDir, "handoffs", "fresh.md"), [
    "---",
    "sessionKey: agent:main",
    "---",
    "",
    "Written after the warm sync.",
  ].join("\n"), "utf-8");

  const recalled = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.ok(recalled.some((chunk) => chunk.sourcePath === "handoffs/warm.md"));
  assert.equal(recalled.some((chunk) => chunk.sourcePath === "handoffs/fresh.md"), false);

  // The persisted state is what served the recall.
  const statePath = resolveOpenClawWorkspaceStatePath(memoryDir, config);
  const persisted = JSON.parse(await readFile(statePath, "utf-8")) as {
    files: Record<string, { deleted: boolean }>;
  };
  assert.equal(persisted.files["handoffs/warm.md"]?.deleted, false);
  assert.equal(persisted.files["handoffs/fresh.md"]?.deleted, undefined);
});

test("background refresh converges persisted state after a stale recall (issue #4193)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-stale-"));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(memoryDir, { recursive: true });
  await mkdir(path.join(workspaceDir, "handoffs"), { recursive: true });

  await writeFile(path.join(workspaceDir, "handoffs", "a.md"), [
    "---",
    "sessionKey: agent:main",
    "---",
    "",
    "First handoff.",
  ].join("\n"), "utf-8");

  const config = baseConfig();
  config.openclawWorkspace!.refreshAfterMs = 0;

  const first = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.ok(first.some((chunk) => chunk.sourcePath === "handoffs/a.md"));

  await writeFile(path.join(workspaceDir, "handoffs", "b.md"), [
    "---",
    "sessionKey: agent:main",
    "---",
    "",
    "Second handoff.",
  ].join("\n"), "utf-8");

  // refreshAfterMs = 0: every recall kicks a background refresh. The next
  // recall still serves persisted state (fast), then we poll the PERSISTED
  // FILE (not the walk) until the background sync lands. No local build -
  // this exercises the same code CI runs.
  const second = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.equal(second.some((chunk) => chunk.sourcePath === "handoffs/b.md"), false);

  const statePath = resolveOpenClawWorkspaceStatePath(memoryDir, config);
  let landed = false;
  for (let attempt = 0; attempt < 200 && !landed; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      const state = JSON.parse(await readFile(statePath, "utf-8")) as {
        files: Record<string, { deleted: boolean }>;
      };
      // The atomic writer replaces the file wholesale; a torn read shows up
      // as JSON.parse throwing, which this retry tolerates.
      landed = state.files["handoffs/b.md"]?.deleted === false;
    } catch {
      continue; // mid-replacement read; the next tick sees the new file
    }
  }
  assert.equal(
    landed,
    true,
    "background refresh should converge the persisted state (waited 10s; check that the detached sync is not being suppressed)",
  );

  const third = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.ok(third.some((chunk) => chunk.sourcePath === "handoffs/b.md"));
});

test("default excludes match nested dependency trees at any depth (issue #4193)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-nested-"));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  await mkdir(path.join(workspaceDir, "repos", "x", "node_modules", "a"), { recursive: true });
  await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
  await mkdir(memoryDir, { recursive: true });

  // A README inside a nested dependency tree: the old root-anchored
  // node_modules/** default never matched repos/x/node_modules/..., so a
  // walker had no signal that this tree is prunable. The new any-depth
  // default excludes it, and the prune-aware walk skips the directory.
  // The fixture writes through parseConfig's own defaults instead of a
  // hand-built config so a default-list change cannot silently untest.
  await writeFile(path.join(workspaceDir, "repos", "x", "node_modules", "a", "README.md"), "dep doc", "utf-8");
  await writeFile(path.join(workspaceDir, "docs", "real.md"), [
    "---",
    "---",
    "",
    "A real workspace doc.",
  ].join("\n"), "utf-8");
  // A dependency doc that the globs DO target, proving the prune only
  // removes excluded trees, not nested included content.
  await writeFile(path.join(workspaceDir, "repos", "x", "docs", "nested-include.md"), [
    "---",
    "namespace: nested",
    "---",
    "",
    "A nested workspace doc outside any excluded tree.",
  ].join("\n"), "utf-8");

  const rawConfig = {
    enabled: true,
    includeFiles: ["IDENTITY.md"],
    maxChunkChars: 400,
    maxResults: 6,
    maxChars: 2400,
    stateDir: "state/native-knowledge",
    obsidianVaults: [],
    openclawWorkspace: {
      enabled: true,
      bootstrapFiles: ["IDENTITY.md", "USER.md"],
      handoffGlobs: ["handoffs/**/*.md"],
      dailySummaryGlobs: ["summaries/**/*.md"],
      automationNoteGlobs: [],
      workspaceDocGlobs: ["docs/**/*.md", "repos/*/docs/**/*.md"],
      sharedSafeGlobs: [],
    },
  };
  const { parseConfig } = await import("@remnic/core/config");
  const config = parseConfig({
    openaiApiKey: "sk-test",
    workspaceDir,
    memoryDir,
    nativeKnowledge: rawConfig,
  }).nativeKnowledge!;

  const chunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.equal(chunks.some((chunk) => chunk.sourcePath.includes("node_modules")), false);
  // Positive result: the nested included doc survives the prune-aware walk.
  assert.ok(chunks.some((chunk) => chunk.sourcePath === "repos/x/docs/nested-include.md"));
});
