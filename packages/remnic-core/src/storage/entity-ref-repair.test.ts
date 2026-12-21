import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { MemoryFile, MemoryFrontmatter } from "../types.js";
import { EntityRefRepair, type EntityRefRepairDeps } from "./entity-ref-repair.js";
import { getCorpusMembershipVersion } from "../projected-path-cache.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-ref-repair-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function frontmatter(id: string): MemoryFrontmatter {
  return {
    id,
    category: "fact",
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-01T00:00:00.000Z",
    source: "test",
    confidence: 0.8,
    confidenceTier: "explicit",
    tags: [],
    entityRef: "legacy-entity",
  };
}

function toMemory(dir: string, id: string): MemoryFile {
  return {
    path: path.join(dir, "facts", `${id}.md`),
    content: `body for ${id}`,
    frontmatter: frontmatter(id),
  };
}

function makeRepair(
  dir: string,
  writes: Array<{ pathname: string; frontmatter: MemoryFrontmatter }>,
  failWrite: (call: number) => boolean
): EntityRefRepair {
  let call = 0;
  const deps: EntityRefRepairDeps = {
    stateDir: dir,
    baseDir: dir,
    currentHistoricalIds: () => ({ "legacy-entity": "canonical-entity" }),
    serializeFrontmatter: (fm) => `---\nid: ${fm.id}\nentityRef: ${fm.entityRef ?? ""}\n---`,
    writeTombstoneBlockedMemory: async (pathname, _fileContent, fm) => {
      call += 1;
      if (failWrite(call)) throw new Error(`simulated write failure ${call}`);
      writes.push({ pathname, frontmatter: fm });
    },
    invalidateAllMemoriesCache: () => {},
    getTombstoneStore: async () => {
      throw new Error("unused");
    },
    tombstonesEnabled: () => false,
    tombstonesNamespace: () => "test",
  };
  return new EntityRefRepair(deps);
}

test("repair rollback to a different id bumps corpus membership", async () => {
  await withDir(async (dir) => {
    const before = toMemory(dir, "previous-id");
    const fm: MemoryFrontmatter = { ...before.frontmatter, id: "written-id" };
    const writes: Array<{ pathname: string; frontmatter: MemoryFrontmatter }> = [];
    const repair = makeRepair(dir, writes, (call) => call === 1);
    const baseline = getCorpusMembershipVersion(dir);

    await assert.rejects(
      repair.repair(before.path, fm, "legacy-entity", {}, before.content, { onFailRestore: before }),
      /simulated write failure 1/
    );

    assert.equal(writes.length, 1, "the rollback restore write ran");
    assert.equal(writes[0]?.pathname, before.path);
    assert.equal(writes[0]?.frontmatter.id, "previous-id");
    assert.equal(getCorpusMembershipVersion(dir), baseline + 1, "restoring a different id is a membership change");
  });
});

test("repair rollback bumps corpus membership even when the restore write fails", async () => {
  await withDir(async (dir) => {
    const before = toMemory(dir, "previous-id");
    const fm: MemoryFrontmatter = { ...before.frontmatter, id: "written-id" };
    const writes: Array<{ pathname: string; frontmatter: MemoryFrontmatter }> = [];
    const repair = makeRepair(dir, writes, () => true);
    const baseline = getCorpusMembershipVersion(dir);

    await assert.rejects(
      repair.repair(before.path, fm, "legacy-entity", {}, before.content, { onFailRestore: before }),
      /simulated write failure 1/
    );

    assert.equal(writes.length, 0);
    assert.equal(getCorpusMembershipVersion(dir), baseline + 1, "the rolled-back id still moves membership");
  });
});

test("same-id repair rollback leaves corpus membership neutral", async () => {
  await withDir(async (dir) => {
    const before = toMemory(dir, "same-id");
    const fm: MemoryFrontmatter = { ...before.frontmatter };
    const writes: Array<{ pathname: string; frontmatter: MemoryFrontmatter }> = [];
    const repair = makeRepair(dir, writes, (call) => call === 1);
    const baseline = getCorpusMembershipVersion(dir);

    await assert.rejects(
      repair.repair(before.path, fm, "legacy-entity", {}, before.content, { onFailRestore: before }),
      /simulated write failure 1/
    );

    assert.equal(writes.length, 1, "the rollback restore write ran");
    assert.equal(getCorpusMembershipVersion(dir), baseline, "a same-id restore stays membership-neutral");
  });
});

test("failed create cleanup bumps corpus membership", async () => {
  await withDir(async (dir) => {
    const created = toMemory(dir, "new-chunk");
    const writes: Array<{ pathname: string; frontmatter: MemoryFrontmatter }> = [];
    const repair = makeRepair(dir, writes, () => true);
    const baseline = getCorpusMembershipVersion(dir);

    await assert.rejects(
      repair.repair(created.path, created.frontmatter, "legacy-entity", {}, created.content, {
        onFailRemove: created.path,
      }),
      /simulated write failure 1/
    );

    assert.equal(writes.length, 0);
    assert.equal(getCorpusMembershipVersion(dir), baseline + 1, "a created file that landed then failed repair bumps");
  });
});
