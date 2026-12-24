import assert from "node:assert/strict";
import test from "node:test";
import type { CompletionOpts } from "../../../providers/types.js";
import { ARMS } from "./arms.js";
import { buildReport } from "./report.js";
import { runArms, SYSTEM_PROMPT } from "./runner.js";
import type { TaskScaffold } from "./scaffold.js";
import { buildFixture } from "./tasks.js";

const { tasks } = buildFixture(8, 1);
const goldFor = new Map(tasks.map((task) => [task.question, task.gold]));

// Hand-written stand-ins for tool output: only recall and trace_path carry the answer.
const scaffolds = new Map(tasks.map((task): [string, TaskScaffold] => {
  const code = task.symbol !== undefined;
  return [task.id, {
    memory_recall: { text: task.suite === "memory" ? `fact ${task.gold}` : "", latencyMs: task.suite === "memory" ? 7 : 400 },
    codegraph_search_graph: { text: code ? "search hit" : "", latencyMs: code ? 1 : null },
    codegraph_trace_path: { text: code ? `caller ${task.gold}` : "", latencyMs: code ? 1 : null },
    codegraph_get_snippet: { text: code ? "snippet body" : "", latencyMs: code ? 1 : null },
    codegraph_get_architecture: { text: "architecture card", latencyMs: 1 },
  }];
}));

const run = { tasks, scaffolds, trials: 1, seed: 1, callTimeoutMs: 60_000 };

/** Test double, not a model: it answers only what the prompt shows it, and does arithmetic. */
function scriptedProvider(calls: { prompt: string; opts?: CompletionOpts }[] = []) {
  return {
    async complete(prompt: string, opts?: CompletionOpts) {
      calls.push({ prompt, opts });
      const question = prompt.slice(prompt.lastIndexOf("QUESTION: ") + "QUESTION: ".length);
      const gold = goldFor.get(question);
      assert.ok(gold);
      const known = prompt.includes(gold) || question.startsWith("A queue");
      return {
        text: `ANSWER: ${known ? gold : "unknown"}`,
        tokens: { input: prompt.length, output: 5 },
        latencyMs: 3,
        model: "scripted",
      };
    },
  };
}

test("arms share the system prompt, question and source, and zero sees no tool output", async () => {
  const calls: { prompt: string; opts?: CompletionOpts }[] = [];
  const { samples, excluded, attempts } = await runArms({ ...run, provider: scriptedProvider(calls) });
  assert.equal(excluded.length, 0);
  assert.equal(attempts, calls.length);
  assert.equal(samples.length, tasks.length * ARMS.length);
  assert.ok(calls.every(({ opts }) => opts?.systemPrompt === SYSTEM_PROMPT && opts.temperature === 0));
  assert.doesNotMatch(SYSTEM_PROMPT, /memory|remnic|tool|codegraph/i);

  for (const task of tasks) {
    const prompts = calls.map(({ prompt }) => prompt).filter((prompt) => prompt.endsWith(`QUESTION: ${task.question}`));
    assert.equal(prompts.length, ARMS.length);
    if (task.source) assert.ok(prompts.every((prompt) => prompt.startsWith(`SOURCE FILES:\n${task.source}`)));
    assert.equal(prompts.filter((prompt) => !prompt.includes("TOOL OUTPUT:")).length, task.suite === "self-contained" ? 3 : task.suite === "memory" ? 1 : 2);
  }
});

test("run order is shuffled and repeats for the same seed", async () => {
  const order = async (seed: number) =>
    (await runArms({ ...run, provider: scriptedProvider(), seed })).samples.map(({ taskId, arm }) => `${taskId}/${arm}`);
  assert.deepEqual(await order(1), await order(1));
  assert.notDeepEqual(await order(1), await order(2));
});

test("one failed arm removes that task from every arm", async () => {
  const provider = scriptedProvider();
  let calls = 0;
  const flaky = {
    async complete(prompt: string, opts?: CompletionOpts) {
      calls += 1;
      if (calls === 3) throw new Error("HTTP 500");
      return provider.complete(prompt, opts);
    },
  };
  const { samples, excluded, attempts } = await runArms({ ...run, provider: flaky });
  // The failed call and the two before it were made, although none of the three is scored.
  assert.equal(attempts, (tasks.length - 1) * ARMS.length + 3);
  assert.equal(attempts, calls);
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].reason, "HTTP 500");
  assert.equal(samples.length, (tasks.length - 1) * ARMS.length);
  assert.ok(samples.every(({ taskId }) => taskId !== excluded[0].taskId));
});

test("missing token counts exclude the block instead of scoring as free", async () => {
  const provider = scriptedProvider();
  const reporting = (tokens: { input: number; output: number }, text?: string) => ({
    async complete(prompt: string, opts?: CompletionOpts) {
      const completion = await provider.complete(prompt, opts);
      return { ...completion, text: text ?? completion.text, tokens };
    },
  });
  for (const [tokens, reason] of [
    [{ input: 0, output: 5 }, /no input token count/],
    [{ input: 9, output: 0 }, /no output token count/],
  ] as const) {
    const { samples, excluded } = await runArms({ ...run, provider: reporting(tokens) });
    assert.equal(samples.length, 0);
    assert.equal(excluded.length, tasks.length);
    assert.match(excluded[0].reason, reason);
  }
  // An empty reply really has no output tokens. It counts as a wrong answer.
  const empty = await runArms({ ...run, provider: reporting({ input: 9, output: 0 }, "") });
  assert.equal(empty.excluded.length, 0);
  assert.ok(empty.samples.every(({ correct }) => correct === 0));
});

test("a call that never finishes is cancelled and excluded, and the run goes on", async () => {
  const provider = scriptedProvider();
  let calls = 0;
  let stuckSignal: AbortSignal | undefined;
  const stuck = {
    async complete(prompt: string, opts?: CompletionOpts) {
      calls += 1;
      if (calls !== 3) return provider.complete(prompt, opts);
      stuckSignal = opts?.signal;
      return new Promise<never>(() => {});
    },
  };
  const { samples, excluded } = await runArms({ ...run, provider: stuck, callTimeoutMs: 50 });
  assert.equal(excluded.length, 1);
  assert.match(excluded[0].reason, /timed out after 50ms: model call/);
  assert.equal(stuckSignal?.aborted, true);
  assert.equal(samples.length, (tasks.length - 1) * ARMS.length);
});

test("a full run separates useful scaffolding from drag", async () => {
  const { report } = await buildReport({ ...run, provider: scriptedProvider(), model: "scripted", margin: 0.1 });
  assert.equal(report.mode, "live");
  assert.equal(report.plannedModelCalls, tasks.length * ARMS.length);
  assert.equal(report.modelCalls, tasks.length * ARMS.length);
  const verdicts = Object.fromEntries((report.recommendations ?? []).map(({ component, verdict }) => [component, verdict]));
  assert.deepEqual(verdicts, {
    memory_recall: "keep",
    codegraph_search_graph: "prune",
    codegraph_trace_path: "gate",
    codegraph_get_snippet: "prune",
    codegraph_get_architecture: "prune",
  });
  assert.equal(report.pruneFirst, "codegraph_get_architecture");

  const vsZero = report.vsZero?.find(({ arm, suite }) => arm === "full" && suite === "memory");
  assert.equal(vsZero?.accuracyDelta, 1);
  // 7 ms of recall and 1 ms of architecture card. The symbol tools are not called for this suite.
  assert.equal(vsZero?.scaffoldMsDelta, 8);
  assert.ok(vsZero.inputTokenDelta > 0);
});

test("latency covers every call a component received, also those that returned nothing", async () => {
  const { report } = await buildReport({ ...run, provider: null, model: null, margin: 0.1 });
  // 8 recalls found something in 7 ms and 24 found nothing in 400 ms.
  assert.deepEqual(report.components.memory_recall, {
    calls: 32, callsWithOutput: 8, latencyMs: { p50: 400, p95: 400, p99: null, max: 400 },
  });
  // Symbol tools are not called for the 16 tasks without a symbol.
  assert.deepEqual(report.components.codegraph_trace_path, {
    calls: 16, callsWithOutput: 16, latencyMs: { p50: 1, p95: 1, p99: null, max: 1 },
  });
  // An arm waits for all of its tools: 400 ms of recall, and 1 ms for each of the four codegraph tools.
  const full = report.armLatency.find(({ arm }) => arm === "full");
  assert.deepEqual(full, { arm: "full", scaffoldMs: { p50: 401, p95: 404, p99: null, max: 404 }, modelMs: null });
  assert.equal(report.modelCalls, 0);
});
