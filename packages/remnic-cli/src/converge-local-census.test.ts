import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { StorageManager } from "@remnic/core";
import { convergeIdentityCachePath } from "@remnic/core/reconcile/cursor.js";

import { loadConvergeIdentityCache } from "./converge-identity-cache.js";
import { planLocalNamespaceCensus } from "./converge-local-census.js";

const TEMPLATE = "Source: {{source}}";

test("a warm census reuses persisted exclusions without re-reading files", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "converge-local-census-excl-"));
  const originalRead = StorageManager.prototype.readMemoryByPath;
  try {
    const storage = new StorageManager(memoryDir);
    const publicWrite = await storage.writeMemory("fact", "The office opens at nine.", {
      source: "test",
      confidence: 1,
    });
    const privateWrite = await storage.writeMemory("preference", "Offer a quiet place.", {
      source: "support-passport",
      tags: ["support-passport-card"],
      confidence: 1,
    });
    const publicRel = path.relative(memoryDir, publicWrite.memory.path).split(path.sep).join("/");
    const privateRel = path.relative(memoryDir, privateWrite.memory.path).split(path.sep).join("/");
    const args = {
      rootDir: memoryDir,
      namespace: "default",
      index: 1,
      total: 1,
      citationTemplate: TEMPLATE,
      cache: null,
      memoryDir,
      peerUrl: "local",
    };

    await planLocalNamespaceCensus(args);

    const persisted = await loadConvergeIdentityCache(
      convergeIdentityCachePath(memoryDir, "local", "default"),
      TEMPLATE
    );
    assert.equal(typeof persisted.get(publicRel)?.statIdentity, "string");
    assert.equal(persisted.get(publicRel)?.excluded, false);

    let publicReads = 0;
    StorageManager.prototype.readMemoryByPath = async function (filePath: string) {
      if (path.resolve(filePath) === path.resolve(publicWrite.memory.path)) publicReads += 1;
      return originalRead.call(this, filePath);
    };

    const warm = await planLocalNamespaceCensus(args);
    assert.equal(publicReads, 0, "a matching persisted exclusion must not re-read the file");
    assert.equal(
      warm.files.some((file) => file.path === privateRel),
      false,
      "private support-passport files stay excluded"
    );
    assert.ok(warm.files.some((file) => file.path === publicRel));
  } finally {
    StorageManager.prototype.readMemoryByPath = originalRead;
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("local census excludes transcripts so it matches the peer apply contract", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "converge-local-census-tx-"));
  try {
    const storage = new StorageManager(memoryDir);
    const fact = await storage.writeMemory("fact", "The office opens at nine.", {
      source: "test",
      confidence: 1,
    });
    const factRel = path.relative(memoryDir, fact.memory.path).split(path.sep).join("/");
    await mkdir(path.join(memoryDir, "transcripts"), { recursive: true });
    await writeFile(path.join(memoryDir, "transcripts", "session.jsonl"), '{"ok":true}\n');

    const census = await planLocalNamespaceCensus({
      rootDir: memoryDir,
      namespace: "default",
      index: 1,
      total: 1,
      citationTemplate: TEMPLATE,
      cache: null,
      memoryDir,
      peerUrl: "local",
    });

    assert.ok(census.files.some((file) => file.path === factRel));
    assert.equal(
      census.files.some((file) => file.path.split("/")[0] === "transcripts"),
      false,
      "transcripts must stay out of the local census"
    );
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("local census carries the deletion revision a TTL expiry records", async () => {
  // #3833: a storage-mediated delete writes a deletion revision, and that
  // record is what lets a plan treat the absent path as a deletion.
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "converge-local-census-del-"));
  try {
    const storage = new StorageManager(memoryDir);
    const keep = await storage.writeMemory("fact", "The office opens at nine.", {
      source: "test",
      confidence: 1,
    });
    const expired = await storage.writeMemory("fact", "A candidate with a ttl.", {
      source: "test",
      confidence: 1,
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const relative = (filePath: string) => path.relative(memoryDir, filePath).split(path.sep).join("/");
    assert.equal((await storage.cleanExpiredTTL()).length, 1, "fixture: the TTL delete ran");

    const census = await planLocalNamespaceCensus({
      rootDir: memoryDir,
      namespace: "default",
      index: 1,
      total: 1,
      citationTemplate: TEMPLATE,
      cache: null,
      memoryDir,
      peerUrl: "local",
    });

    assert.equal(census.files.some((file) => file.path === relative(expired.memory.path)), false);
    assert.equal(Number.isInteger(census.deletions.get(relative(expired.memory.path))), true);
    assert.equal(census.deletions.has(relative(keep.memory.path)), false, "a live file has no deletion record");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("local census drops deletion evidence for excluded or reappeared paths", async () => {
  // A recorded delete is evidence only for a path the census would otherwise
  // carry: one an exclude now skips, or one that exists again, must not let a
  // plan delete the peer's copy (#3833 review).
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "converge-local-census-del-excl-"));
  try {
    const storage = new StorageManager(memoryDir);
    const expired = await storage.writeMemory("fact", "A candidate with a ttl.", {
      source: "test",
      confidence: 1,
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const gone = await storage.writeMemory("fact", "A second candidate with a ttl.", {
      source: "test",
      confidence: 1,
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const relative = (filePath: string) => path.relative(memoryDir, filePath).split(path.sep).join("/");
    const excludedPath = relative(expired.memory.path);
    const keptPath = relative(gone.memory.path);
    assert.equal((await storage.cleanExpiredTTL()).length, 2, "fixture: both TTL deletes ran");
    const base = {
      rootDir: memoryDir,
      namespace: "default",
      index: 1,
      total: 1,
      citationTemplate: TEMPLATE,
      cache: null,
      memoryDir,
      peerUrl: "local",
    };

    const plain = await planLocalNamespaceCensus(base);
    assert.deepEqual([excludedPath, keptPath].map((p) => plain.deletions.has(p)), [true, true]);

    const excluded = await planLocalNamespaceCensus({
      ...base,
      userExcludeRegexps: [new RegExp(excludedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
    });
    assert.equal(excluded.deletions.has(excludedPath), false, "an excluded path is no deletion evidence");
    assert.equal(excluded.deletions.has(keptPath), true, "an included absent path keeps its record");

    await mkdir(path.dirname(path.join(memoryDir, keptPath)), { recursive: true });
    await writeFile(path.join(memoryDir, keptPath), "---\nid: back\n---\nBack again.\n");
    const reappeared = await planLocalNamespaceCensus(base);
    assert.equal(reappeared.deletions.has(keptPath), false, "a path that exists again is no deletion evidence");
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
