import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LastRecallStore, type LastRecallSnapshot } from "./recall-state.js";

test("sessionless recalls produce a request snapshot without saving history", async () => {
  const memoryDir = await mkdtemp(join(tmpdir(), "recall-snapshot-"));
  const writes: string[] = [];
  const store = new LastRecallStore(memoryDir, {
    writeStateFile: async (path) => { writes.push(path); },
  });
  const snapshots: LastRecallSnapshot[] = [];

  try {
    await store.record({
      sessionKey: "",
      query: "synthetic canary",
      memoryIds: ["canary"],
      onSnapshot: (snapshot: LastRecallSnapshot) => { snapshots.push(snapshot); },
    });
    assert.deepEqual(snapshots.map(({ memoryIds }) => memoryIds), [["canary"]]);
    assert.deepEqual(writes, []);
    assert.equal(store.getMostRecent(), null);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
