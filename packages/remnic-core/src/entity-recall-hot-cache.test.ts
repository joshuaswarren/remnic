/**
 * COS-825 hot-path fixes for the entity recall section.
 *
 * Two production-profile hotspots, each pinned by a test:
 *
 * 1. `readAllEntityFiles` keyed its cache on the memory-status version, which
 *    churns with every plain memory write. Under observe traffic the cache was
 *    busted on every recall, so the whole entity store was re-read (and
 *    re-decrypted) per recall. The cache is now validated by an entities-dir
 *    listing snapshot (name, mtime, size) plus the entity-mutation version,
 *    so unrelated memory writes no longer force a re-read while any entity
 *    file change — including one made without a version bump — does.
 *
 * 2. `readMemorySnippet` normalized (and `compactLine` re-normalized) the FULL
 *    memory content, then grapheme-truncated it to 180 units. `compactLine`
 *    now pre-slices its input to a bounded prefix before normalization, which
 *    bounds the regex + grapheme work per snippet. The pin below asserts the
 *    truncated output is unchanged for long plain-text content.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { buildEntityRecallSection } from "./entity-retrieval.js";
import { entityMentionFullRebuildsStarted, entityMentionIndexScopeKeys, settleEntityMentionIndex } from "./entity-mention-index-cache.js";
import { clearMemoryCache, entityCacheStats } from "./memory-cache.js";
import { StorageManager } from "./storage.js";
import { parseConfig } from "./config.js";
import type { TranscriptEntry } from "./types.js";

async function withDir(run: (memoryDir: string, storage: StorageManager) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-entity-hot-"));
  clearMemoryCache();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(memoryDir, storage);
  } finally {
    clearMemoryCache();
    await settleEntityMentionIndex();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

async function entityFilePath(memoryDir: string): Promise<string> {
  const dir = path.join(memoryDir, "entities");
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".md"));
  assert.equal(entries.length, 1, "expected exactly one entity file in the fixture");
  return path.join(dir, entries[0]!);
}

test("a plain memory write does not force an entity store re-read (COS-825)", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeEntity("Alice", "person", ["Alice keeps the ledger."]);
    await storage.readAllEntityFiles();
    const afterFirstRead = { ...entityCacheStats };
    assert.equal(afterFirstRead.rebuilds, 1, "first read rebuilds");

    // A plain fact write bumps memory-status + corpus versions and the mention
    // epoch, but touches no entity file.
    await storage.writeMemory("fact", "an unrelated fact about whales", { source: "test" });
    const entities = await storage.readAllEntityFiles();
    assert.equal(entityCacheStats.rebuilds, afterFirstRead.rebuilds, "no re-read after a memory-only write");
    assert.equal(entityCacheStats.hits, afterFirstRead.hits + 1);
    assert.ok(entities.some((entity) => entity.name === "Alice"));
  });
});

test("an entity file edit invalidates by listing snapshot even without a version bump (COS-825)", async () => {
  await withDir(async (memoryDir, storage) => {
    await storage.writeEntity("Alice", "person", ["Alice keeps the ledger."]);
    await storage.readAllEntityFiles();
    const afterFirstRead = { ...entityCacheStats };

    // Out-of-band edit: no storage-layer write, no version bump. The listing
    // snapshot (mtime + size) is the only signal.
    const filePath = await entityFilePath(memoryDir);
    const raw = await readFile(filePath, "utf8");
    await writeFile(filePath, raw.replace("Alice keeps the ledger.", "Alice keeps the DOUBLE ledger."));
    await utimes(filePath, new Date(), new Date(Date.now() + 5_000));

    const entities = await storage.readAllEntityFiles();
    assert.equal(entityCacheStats.rebuilds, afterFirstRead.rebuilds + 1, "the edit forces one rebuild");
    const alice = entities.find((entity) => entity.name === "Alice");
    assert.ok(alice, "Alice is still present");
    assert.ok(
      alice.facts.some((fact) => fact.includes("DOUBLE ledger")),
      "the rebuilt entity carries the edited fact",
    );
  });
});

test("currentOnly drops superseded memory snippets without narrowing the unfiltered slot (WB #377)", async () => {
  await withDir(async (memoryDir, storage) => {
    const entityRef = await storage.writeEntity("Bob", "person", []);
    await storage.writeMemory("fact", "Bob runs the current deploy.", { source: "test", entityRef });
    const retiring = await storage.writeMemory("fact", "Bob ran the retired deploy.", { source: "test", entityRef });
    const transcriptEntries: TranscriptEntry[] = [];
    const base = {
      storage,
      config: parseConfig({ memoryDir, workspaceDir: path.join(memoryDir, "workspace") }),
      query: "What is the deployment note for Bob?",
      recentTurns: 0,
      maxHints: 2,
      maxSupportingFacts: 2,
      maxRelatedEntities: 2,
      maxChars: 10_000,
      transcriptEntries,
    };
    const unfiltered = await buildEntityRecallSection({ ...base });
    assert.ok(unfiltered, "the unfiltered section builds");
    assert.match(unfiltered, /retired deploy/, "the unfiltered corpus still carries history");
    const warmStrict = await buildEntityRecallSection({ ...base, currentOnly: true });
    assert.ok(warmStrict);
    assert.match(warmStrict, /retired deploy/, "the strict slot links it before the status changes");
    assert.equal(await storage.updateMemoryFrontmatter(retiring.id, { status: "superseded" }), true);
    const filtered = await buildEntityRecallSection({ ...base, currentOnly: true });
    assert.ok(filtered, "the filtered section builds");
    assert.match(filtered, /current deploy/, "the active snippet still links");
    assert.doesNotMatch(filtered, /retired deploy/, "the superseded snippet stays out");
    const unfilteredAgain = await buildEntityRecallSection({ ...base });
    assert.match(
      unfilteredAgain!,
      /retired deploy/,
      "the filtered build must not narrow the unfiltered slot",
    );
  });
});

test("currentOnly drops archived memory snippets even when status stays active (WB #377)", async () => {
  await withDir(async (memoryDir, storage) => {
    const entityRef = await storage.writeEntity("Bob", "person", []);
    await storage.writeMemory("fact", "Bob runs the current deploy.", { source: "test", entityRef });
    const archived = await storage.writeMemory("fact", "Bob ran the archived deploy.", { source: "test", entityRef });
    const base = {
      storage,
      config: parseConfig({ memoryDir, workspaceDir: path.join(memoryDir, "workspace") }),
      query: "What is the deployment note for Bob?",
      recentTurns: 0,
      maxHints: 2,
      maxSupportingFacts: 2,
      maxRelatedEntities: 2,
      maxChars: 10_000,
      transcriptEntries: [] as TranscriptEntry[],
    };
    const warmStrict = await buildEntityRecallSection({ ...base, currentOnly: true });
    assert.ok(warmStrict);
    assert.match(warmStrict, /archived deploy/, "the strict slot links it before archival");
    // Archival flips lifecycleState while status stays "active" on disk —
    // the filter must read the same field the recall pipeline gates on.
    assert.equal(await storage.updateMemoryFrontmatter(archived.id, { lifecycleState: "archived" }), true);
    const filtered = await buildEntityRecallSection({ ...base, currentOnly: true });
    assert.ok(filtered, "the filtered section builds");
    assert.match(filtered, /current deploy/, "the active snippet still links");
    assert.doesNotMatch(filtered, /archived deploy/, "the archived snippet stays out");
  });
});

test("currentOnly and unfiltered recalls keep independent warm slots (WB #377)", async () => {
  await withDir(async (memoryDir, storage) => {
    const entityRef = await storage.writeEntity("Bob", "person", []);
    await storage.writeMemory("fact", "Bob runs the current deploy.", { source: "test", entityRef });
    const transcriptEntries: TranscriptEntry[] = [];
    const base = {
      storage,
      config: parseConfig({ memoryDir, workspaceDir: path.join(memoryDir, "workspace") }),
      query: "What is the deployment note for Bob?",
      recentTurns: 0,
      maxHints: 2,
      maxSupportingFacts: 2,
      maxRelatedEntities: 2,
      maxChars: 10_000,
      transcriptEntries,
    };
    await buildEntityRecallSection({ ...base });
    await buildEntityRecallSection({ ...base, currentOnly: true });
    // Slots are process-wide; scope the keys to this fixture's dir.
    const keys = entityMentionIndexScopeKeys().filter((key) => key.includes(memoryDir));
    const unfilteredKey = keys.find((key) => !key.includes("current-only"));
    const strictKey = keys.find((key) => key.includes("current-only"));
    assert.ok(unfilteredKey && strictKey, "both modes hold a slot");
    await settleEntityMentionIndex();
    const unfilteredRebuilds = entityMentionFullRebuildsStarted(unfilteredKey);
    const strictRebuilds = entityMentionFullRebuildsStarted(strictKey);

    // Re-serving each mode must hit its own warm slot: a family that ignores
    // the mode segment evicts the other mode on every build and pays a full
    // corpus re-index on each switch.
    await buildEntityRecallSection({ ...base });
    await buildEntityRecallSection({ ...base, currentOnly: true });
    assert.equal(
      entityMentionFullRebuildsStarted(unfilteredKey),
      unfilteredRebuilds,
      "the strict build must not evict the unfiltered slot",
    );
    assert.equal(
      entityMentionFullRebuildsStarted(strictKey),
      strictRebuilds,
      "the unfiltered re-serve must not evict the strict slot",
    );
  });
});

test("currentOnly filtering all linked evidence abstains like all-unreliable evidence (WB #377)", async () => {
  await withDir(async (memoryDir, storage) => {
    const entityRef = await storage.writeEntity("Bob", "person", ["Bob archived fact."]);
    const retiring = await storage.writeMemory("fact", "Bob ran the retired deploy.", {
      source: "test",
      entityRef,
      confidence: 0.9,
    });
    assert.equal(await storage.updateMemoryFrontmatter(retiring.id, { status: "superseded" }), true);
    const base = {
      storage,
      config: parseConfig({
        memoryDir,
        workspaceDir: path.join(memoryDir, "workspace"),
        recallConfidenceGateEnabled: true,
      }),
      query: "What is the deployment note for Bob?",
      recentTurns: 0,
      maxHints: 2,
      maxSupportingFacts: 2,
      maxRelatedEntities: 2,
      maxChars: 10_000,
      transcriptEntries: [],
    };
    const unfiltered = await buildEntityRecallSection(base);
    assert.ok(unfiltered);
    assert.match(unfiltered, /retired deploy/, "the ordinary entity section has supporting evidence");
    assert.match(unfiltered, /archived fact/, "the dependent claim is normally shown");
    const section = await buildEntityRecallSection({ ...base, currentOnly: true });
    assert.ok(section);
    assert.match(
      section,
      /not reliable enough to state as fact/,
      "an entity whose linked evidence the filter removed abstains instead of showing claims",
    );
    assert.doesNotMatch(section, /archived fact|retired deploy/, "no claims or snippets ride beside the abstention");
  });
});

test("a long memory still yields the exact 180-unit snippet (COS-825 pre-slice pin)", async () => {
  await withDir(async (memoryDir, storage) => {
    const entityRef = await storage.writeEntity("Bob", "person", []);
    const longBody = `${"deployment note. ".repeat(400)}final marker`;
    await storage.writeMemory("fact", longBody, { source: "test", entityRef });
    const transcriptEntries: TranscriptEntry[] = [];
    const section = await buildEntityRecallSection({
      storage,
      config: parseConfig({ memoryDir, workspaceDir: path.join(memoryDir, "workspace") }),
      query: "What is the deployment note for Bob?",
      recentTurns: 0,
      maxHints: 2,
      maxSupportingFacts: 2,
      maxRelatedEntities: 2,
      maxChars: 10_000,
      transcriptEntries,
    });
    assert.ok(section, "the section builds");
    const normalized = longBody.replace(/\s+/g, " ").trim();
    const expected = `${normalized.slice(0, 179)}…`;
    assert.match(section, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(section, /final marker/, "content past the 180-unit budget stays out");
  });
});
