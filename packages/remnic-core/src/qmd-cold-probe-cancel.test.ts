import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { QmdClient } from "./qmd.js";

function coldClient() {
  const client = new QmdClient("memories", 3, { daemonUrl: "stdio://qmd" });
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<boolean>();
  const state = { active: false, starts: 0 };
  // The fake session never launches qmd, contacts a server, or loads a model.
  Object.assign(client, {
    qmdPath: "qmd",
    cliVersion: undefined,
    daemonAvailable: false,
    daemonSessionPath: "qmd\0\0",
    probeCli: async () => true,
    searchViaSubprocess: async () => [],
    searchGlobalViaSubprocess: async () => [],
    bm25SearchViaSubprocess: async () => [],
    vsearchViaSubprocess: async () => [],
    daemonSession: {
      start: async () => {
        state.starts++;
        started.resolve();
        state.active = await ready.promise;
        return state.active;
      },
      isActive: () => state.active,
      isLoading: () => !state.active,
      callTool: async () => ({ structuredContent: { results: [] } }),
    },
  });
  return { client, started: started.promise, release: () => ready.resolve(true), state };
}

const searches = {
  search: (client: QmdClient, signal: AbortSignal) => client.search("cold", undefined, undefined, undefined, { signal }),
  searchGlobal: (client: QmdClient, signal: AbortSignal) => client.searchGlobal("cold", undefined, { signal }),
  bm25Search: (client: QmdClient, signal: AbortSignal) => client.bm25Search("cold", undefined, undefined, { signal }),
  vectorSearch: (client: QmdClient, signal: AbortSignal) => client.vectorSearch("cold", undefined, undefined, { signal }),
};

for (const [name, search] of Object.entries(searches)) {
  test(`${name} detaches from a cold daemon probe on abort`, async () => {
    const { client, started, release, state } = coldClient();
    const ac = new AbortController();
    const outcome = search(client, ac.signal).then(() => "finished", (error: Error) => error.name);
    try {
      await started;
      ac.abort();
      assert.equal(await Promise.race([outcome, setImmediate("still waiting")]), "AbortError");
      assert.equal(state.active, false);
    } finally {
      release();
      await outcome;
    }
  });
}

test("a pre-aborted search does not start a cold daemon", async () => {
  const { client, release, state } = coldClient();
  release();
  await assert.rejects(searches.search(client, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(state.starts, 0);
});

test("a cancelled availability probe leaves startup usable by another call", async () => {
  const { client, started, release } = coldClient();
  const ac = new AbortController();
  const cancelled = client.probe({ signal: ac.signal });
  try {
    await started;
    const waiting = client.probe();
    ac.abort();
    assert.equal(await Promise.race([cancelled, setImmediate("still waiting")]), false);
    release();
    assert.equal(await waiting, true);
    assert.equal(client.isAvailable(), true);
  } finally {
    release();
    await cancelled;
  }
});
