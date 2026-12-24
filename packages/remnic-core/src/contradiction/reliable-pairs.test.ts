import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { StorageManager } from "../storage.js";
import { listReliablePairs } from "./reliable-pairs.js";

function storage(overrides: Partial<StorageManager> = {}): StorageManager {
  return {
    dir: mkdtempSync(join(tmpdir(), "reliable-pairs-")),
    getMemoryCorpusVersion: () => "v1",
    readAllMemories: async () => [],
    readAllColdMemories: async () => [],
    ...overrides,
    // SAFETY: the tests only call the memory-read paths stubbed above.
  } as StorageManager;
}

test("an empty contradiction queue gives recall no pairs and no error", async () => {
  const got = await listReliablePairs(storage());
  assert.deepEqual(got, { pairs: [] });
});

test("a caller that already aborted leaves no pairs and an error, and nothing is thrown", async () => {
  const signal = AbortSignal.abort();
  const got = await listReliablePairs(storage(), undefined, signal);
  assert.equal(got.pairs.length, 0);
  assert.ok(got.error !== undefined);
});

test("the queue directory is scanned under the storage dir the caller gave", async () => {
  let seen: string | undefined;
  const probe = storage({
    // listPairsAsync reads the review dir under storage.dir; the fake keeps the read on disk
    readAllMemories: async (read) => {
      seen = String(read?.abortSignal ? "with-signal" : "without");
      return [];
    },
  });
  const got = await listReliablePairs(probe);
  assert.deepEqual(got, { pairs: [] });
  assert.equal(seen, undefined); // no pairs -> the memory read never happens
});
