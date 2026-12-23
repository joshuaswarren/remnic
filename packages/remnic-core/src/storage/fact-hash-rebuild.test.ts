import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { asRunningRecall } from "../recall-priority.js";
import type { MemoryFile } from "../types.js";
import { ContentHashIndex } from "./content-hash-index.js";
import { addCorpusHashes } from "./fact-hash-rebuild.js";

function memory(id: string, category = "fact", status = "active"): MemoryFile {
  return { path: `/store/${category}s/${id}.md`, content: id, frontmatter: { id, category, status } } as MemoryFile;
}

/** Hash as a large store would: slow enough that the work spans many slices. */
function slowly(work: (memory: MemoryFile) => string[]): (memory: MemoryFile) => string[] {
  return (item) => {
    const until = performance.now() + 2;
    while (performance.now() < until);
    return work(item);
  };
}

async function withIndex(run: (index: ContentHashIndex) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fact-hash-rebuild-"));
  try {
    const index = new ContentHashIndex(dir);
    index.clear();
    await run(index);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const hashOf = (id: string) => ContentHashIndex.computeHash(id);
const names = (count: number) => Array.from({ length: count }, (_, i) => `m${i}`);
const stillThere = async () => true;
const archivedSince = (...ids: string[]) => async (item: MemoryFile) => !ids.includes(item.frontmatter.id);

test("a request that arrives during the rebuild is answered before the rebuild ends", async () => {
  await withIndex(async (index) => {
    let hashed = 0;
    let hashedWhenAnswered = -1;
    setImmediate(() => { hashedWhenAnswered = hashed; });
    await addCorpusHashes(index, names(60).map((id) => memory(id)), slowly((item) => {
      hashed += 1;
      return [hashOf(item.content)];
    }), stillThere);
    assert.equal(hashed, 60);
    assert.ok(hashedWhenAnswered > 0 && hashedWhenAnswered < 30, `answered after ${hashedWhenAnswered} of 60 memories`);
  });
});

test("the rebuild stands still while a recall takes many turns", async () => {
  await withIndex(async (index) => {
    let hashed = 0;
    let hashedDuringRecall = -1;
    setImmediate(() => void asRunningRecall(async () => {
      const before = hashed;
      for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
      hashedDuringRecall = hashed - before;
    }));
    await addCorpusHashes(index, names(60).map((id) => memory(id)), slowly((item) => {
      hashed += 1;
      return [hashOf(item.content)];
    }), stillThere);
    assert.equal(hashed, 60);
    // Taking turns with the recall would hash nearly all of them in 50 turns.
    assert.ok(hashedDuringRecall >= 0 && hashedDuringRecall < 20, `hashed ${hashedDuringRecall} memories during the recall`);
  });
});

test("a memory archived while the rebuild runs does not come back", async () => {
  await withIndex(async (index) => {
    setImmediate(() => {
      for (const id of ["m0", "m59"]) {
        index.removeByHash(hashOf(id));
        index.removeFactByHash(hashOf(id));
      }
    });
    await addCorpusHashes(index, names(60).map((id) => memory(id)), slowly((item) => [hashOf(item.content)]), archivedSince("m0", "m59"));
    for (const id of ["m0", "m59"]) {
      assert.equal(index.has(id), false, `${id} is in the index`);
      assert.equal(index.hasFact(id), false, `${id} is known as a fact`);
    }
    assert.equal(index.size, 58);
  });
});

test("another memory with the same content keeps the hash of an archived one", async () => {
  await withIndex(async (index) => {
    const archived = { ...memory("archived"), content: "same" };
    const survivor = { ...memory("survivor"), content: "same" };
    setImmediate(() => {
      index.removeByHash(hashOf("same"));
      index.removeFactByHash(hashOf("same"));
    });
    const memories = [...names(60).map((id) => memory(id)), archived, survivor];
    await addCorpusHashes(index, memories, slowly((item) => [hashOf(item.content)]), archivedSince("archived"));
    assert.equal(index.has("same"), true);
    assert.equal(index.hasFact("same"), true);
  });
});

test("a memory archived while the rebuild reads it again does not come back", async () => {
  await withIndex(async (index) => {
    const twins = ["first", "second"].map((id) => ({ ...memory(id), content: "same" }));
    const archive = () => {
      index.removeByHash(hashOf("same"));
      index.removeFactByHash(hashOf("same"));
    };
    archive(); // the first twin
    let secondIsThere = true;
    await addCorpusHashes(index, twins, (item) => [hashOf(item.content)], async (item) => {
      if (item.frontmatter.id === "first") return false;
      const answer = secondIsThere;
      if (secondIsThere) archive(); // the second twin, just after its file was read
      secondIsThere = false;
      return answer;
    });
    assert.equal(index.has("same"), false);
    assert.equal(index.hasFact("same"), false);
  });
});

test("an archived fact keeps the shared hash that another category still holds", async () => {
  await withIndex(async (index) => {
    const fact = { ...memory("fact"), content: "same" };
    const decision = { ...memory("choice", "decision"), content: "same" };
    setImmediate(() => index.removeFactByHash(hashOf("same")));
    const memories = [...names(60).map((id) => memory(id)), fact, decision];
    await addCorpusHashes(index, memories, slowly((item) => [hashOf(item.content)]), archivedSince("fact"));
    assert.equal(index.has("same"), true);
    assert.equal(index.hasFact("same"), false);
  });
});

test("content written again after its removal is known again", async () => {
  await withIndex(async (index) => {
    setImmediate(() => {
      index.removeByHash(hashOf("m59"));
      index.removeFactByHash(hashOf("m59"));
      index.addFact("m59");
    });
    await addCorpusHashes(index, names(60).map((id) => memory(id)), slowly((item) => [hashOf(item.content)]), archivedSince("m59"));
    assert.equal(index.has("m59"), true);
    assert.equal(index.hasFact("m59"), true);
  });
});

test("only active memories are added, facts as facts, and memories without a hash are counted", async () => {
  await withIndex(async (index) => {
    const memories = [memory("fact"), memory("choice", "decision"), memory("old", "fact", "archived"), memory("none")];
    const skipped = await addCorpusHashes(index, memories, (item) => (item.content === "none" ? [] : [hashOf(item.content)]), stillThere);
    assert.equal(skipped, 1);
    assert.deepEqual(["fact", "choice", "old", "none"].map((id) => index.has(id)), [true, true, false, false]);
    assert.deepEqual([index.hasFact("fact"), index.hasFact("choice")], [true, false]);
  });
});
