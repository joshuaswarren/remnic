import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDirectAgent, runTemporalAgent } from "./retrieval-agents.js";

async function makeMemoryDir(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), "remnic-rank-tiebreak-"));
}

test("runDirectAgent orders equal-score entities by docid, not by readdir order", async () => {
  const dir = await makeMemoryDir();
  try {
    const entities = path.join(dir, "entities");
    await fs.promises.mkdir(entities, { recursive: true });
    // Both filenames overlap the query by one token: identical scores. The names are
    // chosen so docid order (zeta first) is unlikely to match readdir order.
    for (const name of ["zeta-query.md", "alpha-query.md"]) {
      await fs.promises.writeFile(path.join(entities, name), `plain notes for ${name}\n`);
    }
    const results = await runDirectAgent("query", dir, 10);
    assert.deepEqual(
      results.map((r) => r.docid),
      ["alpha-query", "zeta-query"]
    );
    assert.deepEqual(
      results.map((r) => r.score),
      [0.5, 0.5]
    );
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test("runTemporalAgent orders same-day memories by docid regardless of index insertion order (#23)", async () => {
  const dir = await makeMemoryDir();
  try {
    const state = path.join(dir, "state");
    await fs.promises.mkdir(state, { recursive: true });
    await fs.promises.mkdir(path.join(dir, "facts"), { recursive: true });
    // The index lists the later docid FIRST: a stable sort without a tiebreaker would
    // keep that insertion order, so the ranking would follow whatever order the indexing
    // machine's readdir produced instead of a canonical one.
    const paths = ["facts/maria.md", "facts/arlo.md"];
    await fs.promises.writeFile(path.join(dir, paths[0]!), "notes\n");
    await fs.promises.writeFile(path.join(dir, paths[1]!), "notes\n");
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await fs.promises.writeFile(path.join(state, "index_time.json"), JSON.stringify({ dates: { [yesterday]: paths } }));
    const results = await runTemporalAgent("what happened", dir, 10);
    assert.equal(results.length, 2);
    assert.deepEqual(
      results.map((r) => r.docid),
      ["arlo", "maria"]
    );
    assert.equal(results[0]!.score, results[1]!.score);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
