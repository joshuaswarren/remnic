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
    memory_recall: { text: task.suite === "memory" ? `fact ${task.gold}` : "", latencyMs: 7 },
    codegraph_search_graph: { text: code ? "search hit" : "", latencyMs: 1 },
    codegraph_trace_path: { text: code ? `caller ${task.gold}` : "", latencyMs: 1 },
    codegraph_get_snippet: { text: code ? "snippet body" : "", latencyMs: 1 },
    codegraph_get_architecture: { text: "architecture card", latencyMs: 1 },
  }];
}));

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
  const { samples, excluded } = await runArms({ provider: scriptedProvider(calls), tasks, scaffolds, trials: 1, seed: 1 });
  assert.equal(excluded.length, 0);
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
    (await runArms({ provider: scriptedProvider(), tasks, scaffolds, trials: 1, seed })).samples.map(({ taskId, arm }) => `${taskId}/${arm}`);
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
  const { samples, excluded } = await runArms({ provider: flaky, tasks, scaffolds, trials: 1, seed: 1 });
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].reason, "HTTP 500");
  assert.equal(samples.length, (tasks.length - 1) * ARMS.length);
  assert.ok(samples.every(({ taskId }) => taskId !== excluded[0].taskId));
});

test("missing token counts exclude the block instead of scoring as free", async () => {
  const provider = scriptedProvider();
  const silent = {
    async complete(prompt: string, opts?: CompletionOpts) {
      return { ...await provider.complete(prompt, opts), tokens: { input: 0, output: 0 } };
    },
  };
  const { samples, excluded } = await runArms({ provider: silent, tasks, scaffolds, trials: 1, seed: 1 });
  assert.equal(samples.length, 0);
  assert.equal(excluded.length, tasks.length);
  assert.match(excluded[0].reason, /no input token count/);
});

test("a full run separates useful scaffolding from drag", async () => {
  const { report } = await buildReport({
    tasks, scaffolds, provider: scriptedProvider(), model: "scripted", trials: 1, seed: 1, margin: 0.1,
  });
  assert.equal(report.mode, "live");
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
  assert.equal(vsZero?.scaffoldMsDelta, 11);
  assert.ok(vsZero.inputTokenDelta > 0);
});
