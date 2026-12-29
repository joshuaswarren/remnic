import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { on } from "node:events";
import { watch } from "node:fs";
import fsPromises, { mkdtemp, mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { parseConfig } from "@remnic/core/config";
import {
  collectNativeKnowledgeChunks,
  resolveOpenClawWorkspaceStatePath,
  searchNativeKnowledge,
  syncOpenClawWorkspaceArtifacts,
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
  await syncOpenClawWorkspaceArtifacts({ workspaceDir, memoryDir, config });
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
  assert.ok(reclassifiedAutomation);
  assert.equal(reclassifiedAutomation.privacyClass, undefined);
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

test("scoped workspace scans skip unrelated trees and warm hits read no directories", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-scoped-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, "workspace");
  const config = baseConfig();
  config.includeFiles = []; // Isolate the workspace adapter from curated IDENTITY variant discovery.
  const adapter = config.openclawWorkspace!;
  adapter.bootstrapFiles = ["setup\\USER.md"];
  adapter.workspaceDocGlobs = ["teams/release-?/notes/*.md", "docs/index.md"];
  const options = { workspaceDir, memoryDir: path.join(root, "memory"), config, defaultNamespace: "default" };
  const included = ["setup/USER.md", "teams/release-a/notes/task.md", "docs/index.md", "handoffs/new/item.md"];
  for (const file of [...included, "repos/big/unrelated.md", "teams/other/readme.md", "docs/archive/old.md"]) {
    await mkdir(path.dirname(path.join(workspaceDir, file)), { recursive: true });
    await writeFile(path.join(workspaceDir, file), `Contents of ${file}`);
  }

  const reads = t.mock.method(fsPromises, "readdir");
  syncBuiltinESMExports();
  t.after(() => {
    reads.mock.restore();
    syncBuiltinESMExports();
  });
  const directories = () => reads.mock.calls.map(({ arguments: [dir] }) =>
    path.relative(workspaceDir, String(dir)).split(path.sep).join("/")).sort();
  const cold = await collectNativeKnowledgeChunks(options);
  assert.deepEqual(cold.map((chunk) => chunk.sourcePath).sort(), included.sort());
  assert.deepEqual(directories(), [
    "", "docs", "handoffs", "handoffs/new", "setup", "teams", "teams/release-a", "teams/release-a/notes",
  ]);

  reads.mock.resetCalls();
  const warm = await collectNativeKnowledgeChunks(options);
  assert.deepEqual(warm.map((chunk) => chunk.sourcePath).sort(), included);
  assert.deepEqual(directories(), []);

  // A leading globstar can match anywhere, even in a tree previously skipped.
  adapter.workspaceDocGlobs.push("**/unrelated.md");
  const expanded = await collectNativeKnowledgeChunks(options);
  assert.ok(expanded.some((chunk) => chunk.sourcePath === "repos/big/unrelated.md"));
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
  // SAFETY: the awaited cold recall wrote the workspace sync fixture to this state path.
  const persisted = JSON.parse(await readFile(statePath, "utf-8")) as {
    files: Record<string, { deleted: boolean }>;
  };
  assert.equal(persisted.files["handoffs/warm.md"]?.deleted, false);
  assert.equal(persisted.files["handoffs/fresh.md"]?.deleted, undefined);
});

test("stale recalls refresh independent workspace state files concurrently (issue #4193)", { timeout: 5_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-stale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaces = await Promise.all(["left", "right"].map(async (id) => {
    // Exercise TTL expiry and a revision change inside a fresh TTL independently.
    const edited = id === "right";
    const config = baseConfig();
    config.openclawWorkspace!.refreshAfterMs = edited ? 60_000 : 0;
    const workspaceDir = path.join(root, id, "workspace");
    const memoryDir = path.join(root, id, "memory");
    const options = { workspaceDir, memoryDir, config, defaultNamespace: "default" };
    const firstPath = `handoffs/${id}-first.md`;
    const nextPath = `handoffs/${id}-next.md`;
    await mkdir(path.join(workspaceDir, "handoffs"), { recursive: true });
    await writeFile(path.join(workspaceDir, firstPath), "First handoff.", "utf-8");
    const first = await collectNativeKnowledgeChunks(options);
    assert.ok(first.some((chunk) => chunk.sourcePath === firstPath), "cold recall must await the initial sync");
    await writeFile(path.join(workspaceDir, nextPath), "Second handoff.", "utf-8");
    if (edited) await writeFile(path.join(workspaceDir, firstPath), "Revised handoff text.");
    return { options, firstPath, nextPath, edited, statePath: resolveOpenClawWorkspaceStatePath(memoryDir, config) };
  }));

  // Listen before recall so the test works even if persistence beats the recall response.
  const persisted = workspaces.map(async ({ statePath, nextPath }) => {
    const watcher = watch(path.dirname(statePath));
    try {
      for await (const [, filename] of on(watcher, "change", { signal: t.signal })) {
        if (filename !== path.basename(statePath)) continue;
        // SAFETY: this file is written only by the workspace state writer for this test.
        const state = JSON.parse(await readFile(statePath, "utf-8")) as {
          files: Record<string, { deleted: boolean }>;
        };
        if (state.files[nextPath]?.deleted === false) return;
      }
    } finally {
      watcher.close();
    }
    assert.fail(`background refresh did not persist ${nextPath}`);
  });

  const recalled = workspaces.map(async ({ options, firstPath, nextPath, edited }) => {
    const chunks = await collectNativeKnowledgeChunks(options);
    assert.equal(chunks.some((chunk) => chunk.sourcePath === firstPath), !edited);
    assert.equal(chunks.some((chunk) => chunk.sourcePath === nextPath), false);
  });
  await Promise.all([...recalled, ...persisted]);
  for (const { options, firstPath, nextPath, edited } of workspaces) {
    options.config.openclawWorkspace!.refreshAfterMs = 60_000;
    const refreshed = await collectNativeKnowledgeChunks(options);
    assert.ok(refreshed.some((chunk) => chunk.sourcePath === nextPath));
    const first = refreshed.find((chunk) => chunk.sourcePath === firstPath);
    assert.equal(first?.content, edited ? "Revised handoff text." : "First handoff.");
  }
});

test("default excludes match nested dependency trees at any depth (issue #4193)", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-nested-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  const nestedDependency = path.join(workspaceDir, "docs", "nested", "node_modules", "a");
  await mkdir(nestedDependency, { recursive: true });
  await writeFile(path.join(nestedDependency, "README.md"), "Dependency doc.", "utf-8");
  await writeFile(path.join(workspaceDir, "docs", "real.md"), "A real workspace doc.", "utf-8");

  // Both files match the include glob. Let parseConfig supply the default excludes.
  const config = parseConfig({
    openaiApiKey: "sk-test",
    nativeKnowledge: {
      enabled: true,
      openclawWorkspace: { enabled: true, workspaceDocGlobs: ["docs/**/*.md"] },
    },
  }).nativeKnowledge;
  assert.ok(config);

  const chunks = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.deepEqual(chunks.map((chunk) => chunk.sourcePath), ["docs/real.md"]);
});
async function writeDoc(workspaceDir: string, name: string, frontmatter: string[]): Promise<void> {
  await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
  await writeFile(
    path.join(workspaceDir, "docs", name),
    ["---", ...frontmatter, "---", "", "Rollout notes body for policy checks.", ""].join("\n"),
    "utf-8",
  );
}

test("warm recall re-checks frontmatter policy when a document reclassifies itself (issue #4196)", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-reclass-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  const config = baseConfig();
  config.openclawWorkspace!.refreshAfterMs = 60_000;
  const options = { workspaceDir, memoryDir, config };

  await writeDoc(workspaceDir, "note.md", ["title: Rollout"]);
  const warmUp = await collectNativeKnowledgeChunks({ ...options, defaultNamespace: "default" });
  assert.ok(warmUp.some((chunk) => chunk.sourcePath === "docs/note.md"));

  // Same adapter config, same configKey: only the document's own frontmatter
  // moved. The warm snapshot must not serve the old grant.
  await writeDoc(workspaceDir, "note.md", ["title: Rollout", "namespace: secret-team"]);

  const restricted = await collectNativeKnowledgeChunks({
    ...options,
    recallNamespaces: ["default"],
    defaultNamespace: "default",
  });
  assert.equal(
    restricted.some((chunk) => chunk.sourcePath === "docs/note.md"),
    false,
    "reclassified document must be withheld on the warm recall that sees the edit",
  );

  await syncOpenClawWorkspaceArtifacts(options);
  const admitted = await collectNativeKnowledgeChunks({
    ...options,
    recallNamespaces: ["default", "secret-team"],
    defaultNamespace: "default",
  });
  const reclassified = admitted.find((chunk) => chunk.sourcePath === "docs/note.md");
  assert.ok(reclassified);
  assert.equal(reclassified.namespace, "secret-team");
});

test("warm recall withholds a document whose frontmatter revokes privacy (issue #4196)", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-privrev-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  const config = baseConfig();
  config.openclawWorkspace!.refreshAfterMs = 60_000;
  const options = { workspaceDir, memoryDir, config };
  const scope = { recallNamespaces: ["default", "team"], defaultNamespace: "default" };

  const original = path.join(workspaceDir, "docs", "private-note.md");
  const replacement = path.join(workspaceDir, "docs", "replacement.md");
  const timestamp = new Date("2026-08-01T00:00:00.000Z");
  await writeDoc(workspaceDir, "private-note.md", ["title: Private", "namespace: team", "privacyClass: public "]);
  await utimes(original, timestamp, timestamp);
  const originalStat = await stat(original);
  const warmUp = await collectNativeKnowledgeChunks({ ...options, ...scope });
  assert.ok(warmUp.some((chunk) => chunk.sourcePath === "docs/private-note.md"));

  await writeDoc(workspaceDir, "replacement.md", ["title: Private", "namespace: team", "privacyClass: private"]);
  await utimes(replacement, timestamp, timestamp);
  await rename(replacement, original);
  const replacedStat = await stat(original);
  assert.equal(replacedStat.mtimeMs, originalStat.mtimeMs);
  assert.equal(replacedStat.size, originalStat.size);

  const revoked = await collectNativeKnowledgeChunks({ ...options, ...scope });
  assert.equal(
    revoked.some((chunk) => chunk.sourcePath === "docs/private-note.md"),
    false,
    "private reclassification must fail closed before the refresh lands",
  );

  await syncOpenClawWorkspaceArtifacts(options);
  const afterRefresh = await collectNativeKnowledgeChunks({ ...options, ...scope });
  assert.equal(afterRefresh.some((chunk) => chunk.sourcePath === "docs/private-note.md"), false);
});

test("warm recall fails closed for a snapshot document that vanished (issue #4196)", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "engram-openclaw-vanish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = path.join(root, "workspace");
  const memoryDir = path.join(root, "memory");
  const config = baseConfig();
  config.openclawWorkspace!.refreshAfterMs = 60_000;

  await writeDoc(workspaceDir, "gone.md", ["title: Gone"]);
  const warmUp = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.ok(warmUp.some((chunk) => chunk.sourcePath === "docs/gone.md"));

  await rm(path.join(workspaceDir, "docs", "gone.md"));
  const recalled = await collectNativeKnowledgeChunks({
    workspaceDir,
    memoryDir,
    config,
    defaultNamespace: "default",
  });
  assert.equal(
    recalled.some((chunk) => chunk.sourcePath === "docs/gone.md"),
    false,
    "an unverifiable grant must not serve chunks",
  );
});
