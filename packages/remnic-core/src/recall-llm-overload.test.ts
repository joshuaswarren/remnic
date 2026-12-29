/**
 * What a recall does when the model server is full: it goes on without the model, at once.
 *
 * Real `LocalLlmClient`, stubbed `fetch`. The clock and the timers stand still, so a call that waits for a backoff or a retry
 * never ends, however fast or busy the machine is. Each test starts with a new client, as the first recall after a start does.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { parseConfig } from "./config.js";
import { resetLocalLlmRateLimitStateForTests } from "./local-llm-rate-limit.js";
import { LocalLlmClient } from "./local-llm.js";
import { NamespaceStorageRouter } from "./namespaces/storage.js";
import {
  fetchQmdMemoryResultsWithRecognitionSwap,
  type RecognitionSearchDeps,
} from "./orchestration/recall-recognition-search.js";
import {
  RECOGNITION_INDEX_VERSION,
  buildRecognitionPrompt,
  parseRecognizerIds,
  saveRecognitionIndex,
} from "./recall-recognition-tier.js";
import { applyRecallRerankProvider } from "./rerank-provider.js";
import type { QmdSearchResult } from "./types.js";

const WAIT_S = 10; // shorter than the client's 15 s budget, so a client that waits at all would wait for this
const FULL = {
  "a 429 that names a wait": () => new Response("{}", { status: 429, headers: { "retry-after": String(WAIT_S) } }),
  "a 429 that names no wait": () => new Response('{"error":"No deployments available"}', { status: 429 }),
  "the proxy's 503 for a busy pool": () =>
    new Response('{"error":"recall pool busy beyond deadline; no fallback"}', { status: 503 }),
};
const says = (content: string) => () => Response.json({ choices: [{ message: { content } }] });

/** The result of `work`, or a failed test when it waits on a timer. */
async function withoutWaiting<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  const done = () => {
    settled = true;
  };
  work.then(done, done);
  const giveUp = performance.now() + 10_000;
  while (!settled) {
    assert.ok(performance.now() < giveUp, "the recall waits for a full model server");
    await nextTurn();
  }
  return work;
}

interface Model {
  answer: () => Response;
  asked: number;
  client: LocalLlmClient;
}

async function withModel(answer: () => Response, run: (model: Model) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const client = new LocalLlmClient(parseConfig({
    memoryDir: "/tmp/remnic-recall-llm-overload-test",
    localLlmEnabled: true,
    localLlmModel: "test-local-model",
    localLlmUrl: "http://127.0.0.1:4399",
  }));
  const model: Model = { answer, asked: 0, client };
  globalThis.fetch = async (url) => {
    if (!String(url).endsWith("/chat/completions")) {
      return Response.json({ object: "list", data: [{ id: "test-local-model" }] });
    }
    model.asked += 1;
    return model.answer();
  };
  resetLocalLlmRateLimitStateForTests();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 24) });
  mock.method(Math, "random", () => 0.5); // the jitter of a backoff that the server does not name
  try {
    await run(model);
  } finally {
    mock.reset();
    globalThis.fetch = original;
    resetLocalLlmRateLimitStateForTests();
  }
}

const found = (name: string): QmdSearchResult => ({ docid: name, path: `facts/${name}.md`, score: 1, snippet: name });

async function rerank(model: Model, query: string): Promise<string> {
  const rows = await withoutWaiting(applyRecallRerankProvider({
    provider: "local",
    query,
    results: [found("a"), found("b")],
    local: model.client,
    timeoutMs: 8_000,
    maxCandidates: 10,
    cacheEnabled: false,
    cacheTtlMs: 0,
  }));
  return rows.map((row) => row.docid).join("");
}

/** A recall over namespaces that each hold the one memory `m-1` and a recognition index of it. */
async function withRecognition(
  model: Model,
  namespaces: string[],
  run: (recall: () => Promise<string[]>, vectorSearches: string[][]) => Promise<void>,
): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "recall-llm-overload-"));
  const vectorSearches: string[][] = [];
  try {
    const config = parseConfig({
      memoryDir,
      namespacesEnabled: true,
      namespacePolicies: namespaces.map((name) => ({ name, readPrincipals: ["*"], writePrincipals: ["*"] })),
      recallRecognitionTier: true,
    });
    const storageRouter = new NamespaceStorageRouter(config);
    for (const namespace of namespaces) {
      const { dir } = await storageRouter.storageFor(namespace);
      await mkdir(path.join(dir, "facts"), { recursive: true });
      await writeFile(path.join(dir, "facts", "m-1.md"), "---\nid: m-1\ncategory: fact\n---\n\nA memory.\n");
      await saveRecognitionIndex(dir, {
        version: RECOGNITION_INDEX_VERSION,
        entries: [{ id: "m-1", description: "trigger for m-1" }],
      });
    }
    const deps: RecognitionSearchDeps = {
      config,
      storageRouter,
      fastLlmForRerank: model.client,
      fetchQmdMemoryResultsWithArtifactTopUp: async (_query, _limit, _hybridLimit, { recallNamespaces }) => {
        vectorSearches.push(recallNamespaces);
        return recallNamespaces.map((namespace) => ({ ...found(`vector-${namespace}`), namespace }));
      },
    };
    await run(async () => {
      const rows = await withoutWaiting(fetchQmdMemoryResultsWithRecognitionSwap(deps, "a question", 5, 5, {
        namespacesEnabled: true,
        recallNamespaces: namespaces,
        resolveNamespace: () => namespaces[0],
      }));
      return rows.map((row) => row.snippet);
    }, vectorSearches);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

for (const [answer, full] of Object.entries(FULL)) {
  test(`${answer}: a rerank keeps the order it was given, and the next one does not ask`, async () => {
    await withModel(full, async (model) => {
      assert.equal(await rerank(model, "first"), "ab");
      assert.equal(await rerank(model, "second"), "ab");
      assert.equal(model.asked, 1);
    });
  });

  test(`${answer}: vector search answers for the recognizer, in every namespace, after one request`, async () => {
    await withModel(full, (model) =>
      withRecognition(model, ["alpha", "beta"], async (recall, vectorSearches) => {
        for (const _ of ["first", "second"]) {
          assert.deepEqual(await recall(), ["vector-alpha", "vector-beta"]);
        }
        assert.deepEqual(vectorSearches, [["alpha", "beta"], ["alpha", "beta"]]);
        assert.equal(model.asked, 1);
      }));
  });
}

test("a recall asks a full server once, also when the backoff comes out at zero", async () => {
  await withModel(FULL["a 429 that names no wait"], async (model) => {
    mock.method(Math, "random", () => 0);
    assert.equal(await rerank(model, "first"), "ab");
    assert.equal(model.asked, 1);
  });
});

test("a recall asks the model again once the wait that the server named is over", async () => {
  await withModel(FULL["a 429 that names a wait"], async (model) => {
    await rerank(model, "full");
    model.answer = says('{"order":[2,1]}');
    mock.timers.tick(WAIT_S * 1000 - 1);
    assert.equal(await rerank(model, "a moment early"), "ab");
    mock.timers.tick(1);
    assert.equal(await rerank(model, "free again"), "ba");
    assert.equal(model.asked, 2);
  });
});

test("background work still waits for the server and sends its request again", async () => {
  await withModel(FULL["a 429 that names a wait"], async (model) => {
    let settled = false;
    const summary = model.client
      .chatCompletion([{ role: "user", content: "x" }], { operation: "lcm-summarize", priority: "background" })
      .finally(() => {
        settled = true;
      });
    while (model.asked === 0) await nextTurn();
    for (let turn = 0; turn < 50; turn += 1) await nextTurn();
    assert.deepEqual([settled, model.asked], [false, 1]);
    model.answer = says("a summary");
    mock.timers.tick(WAIT_S * 1000);
    assert.equal((await withoutWaiting(summary))?.content, "a summary");
  });
});

for (const [verdict, reply, results, searches] of [
  ["names a memory is believed", "m-1", ["trigger for m-1"], []],
  ["says that none matches is believed", "[]", [], []],
  ["says nothing at all is replaced by vector search", "", ["vector-alpha"], [["alpha"]]],
] as const) {
  test(`a recognizer that ${verdict}`, async () => {
    await withModel(says(reply), (model) =>
      withRecognition(model, ["alpha"], async (recall, vectorSearches) => {
        assert.deepEqual(await recall(), results);
        assert.deepEqual(vectorSearches, searches);
      }));
  });
}

test("the recognizer is asked for an answer that is not empty when no memory matches", () => {
  const prompt = buildRecognitionPrompt("a question", [{ id: "m-1", description: "x" }]);
  assert.match(prompt, /If none bear on the question, answer with \[\]\.$/);
  assert.deepEqual(parseRecognizerIds("[]"), []);
});
