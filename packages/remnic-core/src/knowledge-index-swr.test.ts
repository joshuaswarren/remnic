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
    const writer = new StorageManager(memoryDir);
    await reader.writeEntity("Alice", "person", ["Alice works on the launch."]);
    const warm = await reader.buildKnowledgeIndex(config, limits);
    assert.match(warm.result, /\bAlice\b/);
    // Scenario 1 - a REJECTING corpus read (the store locked, the
    // directory vanished): the stale corpus must keep serving, the failed
    // rebuild's rejection must be consumed (no unhandled rejection), the
    // slot must clear on settle, and later writes must still land a fresh
    // rebuild with the real reader.
    const real = reader.readAllEntityFiles.bind(reader);
    reader.readAllEntityFiles = async () => {
      throw new Error("secure store locked");
    };
    await writer.writeEntity("Bob", "person", ["Bob works on the launch."]);
    const stale = await reader.buildKnowledgeIndex(config, limits);
    assert.match(stale.result, /\bAlice\b/, "the stale corpus survives a rejecting rebuild");
    assert.doesNotMatch(stale.result, /\bBob\b/, "the stale serve does not include the unbuilt write");
    await reader.whenKnowledgeIndexFresh()?.catch(() => {});
    reader.readAllEntityFiles = real;
    await writer.writeEntity("Carol", "person", ["Carol works on the launch."]);
    await reader.buildKnowledgeIndex(config, limits);
    await reader.whenKnowledgeIndexFresh();
    const recovered = await reader.buildKnowledgeIndex(config, limits);
    assert.match(recovered.result, /\bAlice\b/, "the next read restores the corpus");
    assert.match(recovered.result, /\bBob\b/, "the restored read carries the post-failure write");
    assert.match(recovered.result, /\bCarol\b/, "the restored read carries the write after the failure");

    // Scenario 2 - a corpus read that resolves EMPTY (a legitimate
    // host-visible shape on a locked store): the SWR serve hands back the
    // last good corpus first, and the background rebuild publishes the
    // empty index for the next call.
    reader.readAllEntityFiles = async () => [];
    await writer.writeEntity("Dara", "person", ["Dara works on the launch."]);
    const staleBeforeEmpty = await reader.buildKnowledgeIndex(config, limits);
    assert.match(staleBeforeEmpty.result, /\bAlice\b/, "the last good corpus serves before the empty rebuild lands");
    await reader.whenKnowledgeIndexFresh();
    const empty = await reader.buildKnowledgeIndex(config, limits);
    assert.equal(empty.result, "", "the refreshed rebuild serves the stubbed empty corpus");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a same-manager write patches the cached corpus so the next recall is a fresh cache hit", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-ki-swr-patch-"));
  try {
    const config = parseConfig({ openaiApiKey: "sk-test", memoryDir });
    const limits = { maxEntities: 20, maxChars: 4000 };
    const writer = new StorageManager(memoryDir);
    await writer.writeEntity("Alice", "person", ["Alice works on the launch."]);
    const warm = await writer.buildKnowledgeIndex(config, limits);
    assert.match(warm.result, /\bAlice\b/);
    // The mutation upserts the written entity into the cached scored corpus
    // and re-stamps it at the CURRENT revision (the patch runs after the
    // revision bump): the next recall takes the TTL-FRESH branch, not SWR -
    // proven by zero corpus reads (a stale serve would kick a background
    // rebuild and an inline build would read the corpus synchronously).
    let corpusReads = 0;
    const realRead = writer.readAllEntityFiles.bind(writer);
    writer.readAllEntityFiles = async () => {
      corpusReads += 1;
      return realRead();
    };
    await writer.writeEntity("Bob", "person", ["Bob works on the launch."]);
    const patched = await writer.buildKnowledgeIndex(config, limits);
    assert.equal(patched.cached, true, "the patched cache serves as a cache hit");
    assert.equal(corpusReads, 0, "the patched recall triggers no corpus read (fresh hit, not SWR-stale)");
    assert.match(patched.result, /\bBob\b/, "the just-written entity is visible immediately");
    assert.match(patched.result, /\bAlice\b/, "the pre-write entity survives the patch");
    assert.equal(await writer.whenKnowledgeIndexFresh(), null, "no background rebuild was kicked");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("an interleaved peer write is not masked by the same-manager patch (R -> peer R+1 -> local R+2)", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-ki-swr-mask-"));
  try {
    const config = parseConfig({ openaiApiKey: "sk-test", memoryDir });
    const limits = { maxEntities: 20, maxChars: 4000 };
    const writer = new StorageManager(memoryDir);
    const peer = new StorageManager(memoryDir);
    await writer.writeEntity("Alice", "person", ["Alice works on the launch."]);
    await writer.buildKnowledgeIndex(config, limits);
    // Peer write bumps the shared revision without touching this manager's
    // cache: the cache now lags the shared state by one revision.
    await peer.writeEntity("Carol", "person", ["Carol works on the launch."]);
    // The local write must NOT stamp the cache past the peer write.
    await writer.writeEntity("Bob", "person", ["Bob works on the launch."]);
    const served = await writer.buildKnowledgeIndex(config, limits);
    assert.doesNotMatch(served.result, /\bBob\b/, "the interleaved sequence stays stale, not freshly patched");
    await writer.whenKnowledgeIndexFresh();
    const converged = await writer.buildKnowledgeIndex(config, limits);
    assert.match(converged.result, /\bCarol\b/, "the peer write converges via the background rebuild");
    assert.match(converged.result, /\bBob\b/, "the local write converges too");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
