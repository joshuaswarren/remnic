import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { StorageManager } from "../storage.js";
import type { MemoryFile, MemoryFrontmatter, MemoryStatus } from "../types.js";
import {
  DEFAULT_UNTRUSTED_SOURCE_ORIGINS,
  UNTRUSTED_SOURCE_QUARANTINE_TAG,
  type UntrustedSourceQuarantineStorage,
  healUntrustedSourceQuarantine,
  sweepUntrustedSourceMemories,
} from "./untrusted-source-quarantine.js";

type MemoryOptions = {
  origin?: string;
  status?: MemoryStatus;
  tags?: string[];
  source?: string;
  archivedAt?: string;
};

function makeMemory(root: string, id: string, options: MemoryOptions = {}): MemoryFile {
  const timestamp = "2026-12-20T12:00:00.000Z";
  const frontmatter: MemoryFrontmatter = {
    id,
    category: "fact",
    created: timestamp,
    updated: timestamp,
    source: options.source ?? "test",
    confidence: 0.8,
    confidenceTier: "explicit",
    tags: options.tags ?? [],
  };
  if (options.status) frontmatter.status = options.status;
  if (options.origin) frontmatter.origin = options.origin;
  if (options.archivedAt) frontmatter.archivedAt = options.archivedAt;
  return {
    path: path.join(root, "facts", "2026-12-20", `${id}.md`),
    content: `content for ${id}`,
    frontmatter,
  };
}

async function writeMemoryFixture(memory: MemoryFile): Promise<void> {
  const fm = memory.frontmatter;
  const raw = [
    "---",
    `id: ${fm.id}`,
    `category: ${fm.category}`,
    `created: ${fm.created}`,
    `updated: ${fm.updated}`,
    `source: ${fm.source}`,
    `confidence: ${fm.confidence}`,
    `confidenceTier: ${fm.confidenceTier}`,
    `tags: [${(fm.tags ?? []).map((tag) => `"${tag}"`).join(", ")}]`,
    ...(fm.status ? [`status: ${fm.status}`] : []),
    ...(fm.origin ? [`origin: ${fm.origin}`] : []),
    ...(fm.archivedAt ? [`archivedAt: ${fm.archivedAt}`] : []),
    "---",
    memory.content,
    "",
  ].join("\n");
  await mkdir(path.dirname(memory.path), { recursive: true });
  await writeFile(memory.path, raw, "utf8");
}

function memoryStorage(memories: MemoryFile[]): UntrustedSourceQuarantineStorage {
  return {
    readAllMemories: async () => memories,
    readMemoryByPath: async (p: string) => memories.find((m) => m.path === p) ?? null,
    writeMemoryFrontmatterIfUnchanged: async (memory, patch) => {
      Object.assign(memory.frontmatter, patch);
      return true;
    },
  };
}

test("sweep dry-run reports untrusted-source memories without mutating", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-dry-"));
  try {
    const memories = [
      makeMemory(root, "imported-invoice", { origin: "import:documents", source: "import-documents" }),
      makeMemory(root, "connector-row", { origin: "connector:calendar" }),
      makeMemory(root, "tool-row", { origin: "tool_output" }),
      makeMemory(root, "user-fact", { origin: "user" }),
      makeMemory(root, "legacy-no-origin", {}),
      makeMemory(root, "already-quarantined", { origin: "import:documents", status: "quarantined" }),
    ];
    const report = await sweepUntrustedSourceMemories({
      memoryDir: root,
      storage: memoryStorage(memories),
    });
    assert.equal(report.dryRun, true);
    assert.equal(report.scannedMemories, 6);
    assert.equal(report.activeMemories, 5);
    assert.equal(report.untrustedMatches, 3);
    assert.deepEqual(report.matches.map((match) => match.memoryId).sort(), [
      "connector-row",
      "imported-invoice",
      "tool-row",
    ]);
    assert.equal(report.quarantinedMemoryIds.length, 0);
    assert.equal(memories[0].frontmatter.status, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sweep write quarantines untrusted rows, tags them, and skips trusted/legacy", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-write-"));
  try {
    const memories = [
      makeMemory(root, "imported-invoice", { origin: "import:documents" }),
      makeMemory(root, "user-fact", { origin: "user" }),
      makeMemory(root, "legacy-no-origin", {}),
    ];
    const report = await sweepUntrustedSourceMemories({
      memoryDir: root,
      storage: memoryStorage(memories),
      write: true,
      now: new Date("2026-12-20T13:00:00.000Z"),
    });
    assert.equal(report.quarantinedMemoryIds.length, 1);
    assert.deepEqual(report.quarantinedMemoryIds, ["imported-invoice"]);
    const quarantined = memories[0].frontmatter;
    assert.equal(quarantined.status, "quarantined");
    assert.ok(quarantined.tags?.includes(UNTRUSTED_SOURCE_QUARANTINE_TAG));
    assert.equal(quarantined.updated, "2026-12-20T13:00:00.000Z");
    assert.equal(memories[1].frontmatter.status, undefined);
    assert.equal(memories[2].frontmatter.status, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("includeUnknownOrigins widens the sweep to absent/unknown provenance", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-unknown-"));
  try {
    const memories = [
      makeMemory(root, "legacy-no-origin", {}),
      makeMemory(root, "explicit-unknown", { origin: "unknown" }),
      makeMemory(root, "user-fact", { origin: "user" }),
    ];
    const narrow = await sweepUntrustedSourceMemories({
      memoryDir: root,
      storage: memoryStorage(memories),
    });
    assert.equal(narrow.untrustedMatches, 0);
    const wide = await sweepUntrustedSourceMemories({
      memoryDir: root,
      storage: memoryStorage(memories),
      includeUnknownOrigins: true,
      write: true,
    });
    assert.equal(wide.untrustedMatches, 2);
    assert.deepEqual(wide.quarantinedMemoryIds.sort(), ["explicit-unknown", "legacy-no-origin"]);
    assert.equal(memories[2].frontmatter.status, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("custom untrustedOrigins replaces the default external-source set", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-custom-"));
  try {
    const memories = [
      makeMemory(root, "imported-invoice", { origin: "import:documents" }),
      makeMemory(root, "connector-row", { origin: "connector:calendar" }),
    ];
    const report = await sweepUntrustedSourceMemories({
      memoryDir: root,
      storage: memoryStorage(memories),
      untrustedOrigins: ["connector:*"],
      write: true,
    });
    assert.deepEqual(report.quarantinedMemoryIds, ["connector-row"]);
    assert.ok(DEFAULT_UNTRUSTED_SOURCE_ORIGINS.includes("import:*"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("heal restores only sweep-tagged quarantined rows and keeps origin provenance", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-heal-"));
  try {
    const memories = [
      makeMemory(root, "swept", {
        origin: "import:documents",
        status: "quarantined",
        tags: [UNTRUSTED_SOURCE_QUARANTINE_TAG, "keep-me"],
      }),
      makeMemory(root, "manual-quarantine", {
        origin: "import:documents",
        status: "quarantined",
        tags: [],
      }),
      makeMemory(root, "swept-but-active", {
        origin: "user",
        status: "active",
        tags: [UNTRUSTED_SOURCE_QUARANTINE_TAG],
      }),
    ];
    const dry = await healUntrustedSourceQuarantine({
      memoryDir: root,
      storage: memoryStorage(memories),
    });
    assert.equal(dry.untrustedMatches, 1);
    assert.equal(dry.healedMemoryIds.length, 0);
    const report = await healUntrustedSourceQuarantine({
      memoryDir: root,
      storage: memoryStorage(memories),
      write: true,
      now: new Date("2026-12-20T14:00:00.000Z"),
    });
    assert.deepEqual(report.healedMemoryIds, ["swept"]);
    const healed = memories[0].frontmatter;
    assert.equal(healed.status, "active");
    assert.equal(healed.origin, "import:documents");
    assert.deepEqual(healed.tags, ["keep-me"]);
    assert.equal(memories[1].frontmatter.status, "quarantined");
    assert.equal(memories[2].frontmatter.status, "active");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("heal --ids narrows restoration to the named memories", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-heal-ids-"));
  try {
    const memories = [
      makeMemory(root, "swept-a", {
        origin: "import:a",
        status: "quarantined",
        tags: [UNTRUSTED_SOURCE_QUARANTINE_TAG],
      }),
      makeMemory(root, "swept-b", {
        origin: "import:b",
        status: "quarantined",
        tags: [UNTRUSTED_SOURCE_QUARANTINE_TAG],
      }),
    ];
    const report = await healUntrustedSourceQuarantine({
      memoryDir: root,
      storage: memoryStorage(memories),
      memoryIds: ["swept-a"],
      write: true,
    });
    assert.deepEqual(report.healedMemoryIds, ["swept-a"]);
    assert.equal(memories[0].frontmatter.status, "active");
    assert.equal(memories[1].frontmatter.status, "quarantined");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sweep + heal round-trip through real StorageManager frontmatter serialization", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-uq-real-"));
  try {
    const storage = new StorageManager(root);
    await storage.ensureDirectories();
    const imported = makeMemory(root, "invoice-import", { origin: "import:invoices", source: "import-csv" });
    const trusted = makeMemory(root, "user-note", { origin: "user" });
    await writeMemoryFixture(imported);
    await writeMemoryFixture(trusted);

    const sweep = await sweepUntrustedSourceMemories({
      memoryDir: root,
      storage,
      write: true,
    });
    assert.deepEqual(sweep.quarantinedMemoryIds, ["invoice-import"]);

    const reread = await storage.readMemoryByPath(imported.path);
    assert.ok(reread);
    assert.equal(reread.frontmatter.status, "quarantined");
    assert.ok(reread.frontmatter.tags?.includes(UNTRUSTED_SOURCE_QUARANTINE_TAG));
    assert.equal(reread.frontmatter.origin, "import:invoices");

    const heal = await healUntrustedSourceQuarantine({
      memoryDir: root,
      storage,
      write: true,
    });
    assert.deepEqual(heal.healedMemoryIds, ["invoice-import"]);
    const restored = await storage.readMemoryByPath(imported.path);
    assert.ok(restored);
    assert.equal(restored.frontmatter.status, "active");
    assert.equal(restored.frontmatter.origin, "import:invoices");
    assert.ok(!(restored.frontmatter.tags ?? []).includes(UNTRUSTED_SOURCE_QUARANTINE_TAG));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
