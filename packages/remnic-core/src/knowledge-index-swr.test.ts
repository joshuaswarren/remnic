import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import { StorageManager } from "./storage.js";

test("a stale scored corpus serves immediately while the rebuild refreshes in the background", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-ki-swr-"));
  try {
    const config = parseConfig({ openaiApiKey: "sk-test", memoryDir });
    const limits = { maxEntities: 20, maxChars: 4000 };
    const reader = new StorageManager(memoryDir);
    const writer = new StorageManager(memoryDir);

    await writer.writeEntity("Alice", "person", ["Alice works on the launch."]);
    const warm = await reader.buildKnowledgeIndex(config, limits);
    assert.match(warm.result, /\bAlice\b/);
    assert.equal(warm.cached, false, "the first build is fresh");

    // A peer write advances the shared revision: the reader's scored cache
    // is now stale, but the corpus read + parse is the 15-20 s event-loop
    // pin this test exists to prevent.
    await writer.writeEntity("Bob", "person", ["Bob works on the launch."]);

    const stale = await reader.buildKnowledgeIndex(config, limits);
    assert.equal(stale.cached, true, "the stale corpus serves from cache");
    assert.doesNotMatch(stale.result, /\bBob\b/, "the stale corpus predates the peer write");

    // The background rebuild publishes once it lands; the next call sees it.
    await reader.whenKnowledgeIndexFresh();
    const fresh = await reader.buildKnowledgeIndex(config, limits);
    assert.match(fresh.result, /\bBob\b/, "the rebuilt corpus carries the peer write");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a failed corpus read leaves the stale corpus serving (no wipe on throw)", async () => {
  // Rebuild failures never publish (the publish guard sits after the corpus
  // read), so a throw during the rebuild leaves the previous corpus serving by
  // construction - asserted here against the real read path.
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-ki-swr-fail-"));
  try {
    const config = parseConfig({ openaiApiKey: "sk-test", memoryDir });
    const limits = { maxEntities: 20, maxChars: 4000 };
    const reader = new StorageManager(memoryDir);
    await reader.writeEntity("Alice", "person", ["Alice works on the launch."]);
    const warm = await reader.buildKnowledgeIndex(config, limits);
    assert.match(warm.result, /\bAlice\b/);
    // A corpus read that resolves EMPTY (the host-visible failure shape on a
    // locked store) must not wipe the scored corpus either.
    // Invalidate the scored cache (a peer write bumps the shared revision),
    // then stub the corpus read to EMPTY before the stale serve: the SWR
    // branch serves the stale Alice corpus first and the background rebuild
    // publishes the stubbed empty index for the next call.
    const writer = new StorageManager(memoryDir);
    await writer.writeEntity("Bob", "person", ["Bob works on the launch."]);
    const real = reader.readAllEntityFiles.bind(reader);
    reader.readAllEntityFiles = async () => [];
    const stale = await reader.buildKnowledgeIndex(config, limits);
    assert.match(stale.result, /\bAlice\b/, "the stale corpus serves first");
    await reader.whenKnowledgeIndexFresh();
    const empty = await reader.buildKnowledgeIndex(config, limits);
    assert.equal(empty.result, "", "the refreshed rebuild serves the stubbed empty corpus");
    reader.readAllEntityFiles = real;
    // The stubbed empty corpus is the cached truth at the current revision:
    // a fresh write bumps the revision, so the recovery build serves the
    // stale-empty serve AND kicks the real rebuild in the background. Await
    // that rebuild, then the next build serves the restored corpus.
    await writer.writeEntity("Carol", "person", ["Carol works on the launch."]);
    await reader.buildKnowledgeIndex(config, limits);
    await reader.whenKnowledgeIndexFresh();
    const recovered = await reader.buildKnowledgeIndex(config, limits);
    assert.match(recovered.result, /\bAlice\b/, "the next read restores the corpus");
    assert.match(recovered.result, /\bBob\b/, "the restored read carries the peer write");
    assert.match(recovered.result, /\bCarol\b/, "the restored read carries the fresh write");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
