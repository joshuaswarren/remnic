import assert from "node:assert/strict";
import test from "node:test";
import { ARMS, COMPONENTS, type ComponentId } from "./arms.js";
import { buildReport } from "./report.js";
import type { TaskScaffold } from "./scaffold.js";
import { type AblationTask, buildFixture } from "./tasks.js";

const { tasks } = buildFixture(8, 1);

/** Hand-written tool output. By default only recall and trace_path carry the answer. */
function scaffoldsWith(
  change: (task: AblationTask) => Partial<Record<ComponentId, string>> = () => ({}),
  forTasks = tasks,
) {
  return new Map(forTasks.map((task): [string, TaskScaffold] => {
    const code = task.symbol !== undefined;
    const text = {
      memory_recall: task.suite === "memory" ? `fact ${task.gold}` : "",
      codegraph_search_graph: code ? "search hit, longer than the snippet" : "",
      codegraph_trace_path: code ? `caller ${task.gold}` : "",
      codegraph_get_snippet: code ? "snippet body" : "",
      codegraph_get_architecture: "architecture card, the longest of the blocks that never carry an answer",
      ...change(task),
    };
    const block = (id: ComponentId) => ({ text: text[id], latencyMs: 1 });
    return [task.id, {
      memory_recall: block("memory_recall"),
      codegraph_search_graph: block("codegraph_search_graph"),
      codegraph_trace_path: block("codegraph_trace_path"),
      codegraph_get_snippet: block("codegraph_get_snippet"),
      codegraph_get_architecture: block("codegraph_get_architecture"),
    }];
  }));
}

/** Test double, not a model. `knows` decides whether a prompt is enough to answer. */
async function run(options: {
  tasks?: AblationTask[];
  scaffolds?: Map<string, TaskScaffold>;
  seed?: number;
  knows?: (prompt: string, gold: string, call: number) => boolean;
} = {}) {
  const { seed = 1, knows = (prompt, gold) => prompt.includes(gold) } = options;
  const own = options.tasks ?? tasks;
  const scaffolds = options.scaffolds ?? scaffoldsWith(undefined, own);
  const goldFor = new Map(own.map((task) => [task.question, task.gold]));
  let calls = 0;
  const provider = {
    async complete(prompt: string) {
      calls += 1;
      const question = prompt.slice(prompt.lastIndexOf("QUESTION: ") + "QUESTION: ".length);
      const gold = goldFor.get(question);
      assert.ok(gold);
      const answered = question.startsWith("A queue") || knows(prompt, gold, calls);
      return {
        text: `ANSWER: ${answered ? gold : "unknown"}`,
        tokens: { input: prompt.length, output: 5 },
        latencyMs: 3,
        model: "scripted",
      };
    },
  };
  const { report, autoPruneSamples } = await buildReport({
    tasks: own, scaffolds, provider, model: "scripted", trials: 1, seed, margin: 0.1, callTimeoutMs: 60_000, pruneRounds: true,
  });
  assert.ok(report.autoPrune);
  assert.equal(report.modelCalls, calls);
  return { autoPrune: report.autoPrune, autoPruneSamples, calls };
}

test("drag is removed one component at a time until only useful components remain", async () => {
  const { autoPrune, autoPruneSamples } = await run();
  assert.deepEqual(autoPrune.removed, ["codegraph_get_architecture", "codegraph_search_graph", "codegraph_get_snippet"]);
  assert.deepEqual(autoPrune.remaining, ["memory_recall", "codegraph_trace_path"]);
  assert.ok(autoPrune.rounds.every(({ confirmed, excluded }) => confirmed && excluded.length === 0));
  // Each round compares the full stack, the smaller stack, and that stack without each component left in it.
  assert.deepEqual(autoPruneSamples.map((samples) => samples.length / tasks.length), [6, 5, 4]);
  // Every check is against the full stack, so the tokens saved add up.
  const saved = autoPrune.rounds.map(({ check }) => check?.overall.inputTokenDelta ?? 0);
  assert.ok(saved[0] < saved[1] && saved[1] < saved[2]);
});

test("of two components that deliver the same answer, one is kept", async () => {
  const { autoPrune } = await run({
    scaffolds: scaffoldsWith((task) => task.symbol ? { codegraph_search_graph: `also names ${task.gold}` } : {}),
  });
  const kept = autoPrune.remaining.filter((id) => id === "codegraph_search_graph" || id === "codegraph_trace_path");
  assert.equal(kept.length, 1);
  assert.ok(autoPrune.remaining.includes("memory_recall"));
});

test("a removal that fails on new calls is undone and ends the search", async () => {
  const mainRun = tasks.length * ARMS.length;
  const { autoPrune } = await run({
    knows: (prompt, gold, call) => prompt.includes(gold) && (call <= mainRun || prompt.includes("architecture card")),
  });
  assert.equal(autoPrune.rounds.length, 1);
  assert.equal(autoPrune.rounds[0].removed, "codegraph_get_architecture");
  assert.equal(autoPrune.rounds[0].confirmed, false);
  assert.deepEqual(autoPrune.removed, []);
  assert.deepEqual(autoPrune.remaining, COMPONENTS);
});

test("losses that are each within the margin stop the pruning once they add up to more", async () => {
  const larger = buildFixture(16, 1).tasks;
  // Two idle tools are each needed for one task of the same suite. One task in 16 is within the margin of 0.1, two are not.
  const needs = new Map([["code-unseen-0", "architecture card"], ["code-unseen-1", "search hit"]].map(([id, marker]) =>
    [larger.find((task) => task.id === id)?.gold, marker]));
  const { autoPrune } = await run({
    tasks: larger,
    knows: (prompt, gold) => prompt.includes(gold) && prompt.includes(needs.get(gold) ?? ""),
  });
  assert.deepEqual(autoPrune.rounds.map(({ removed, confirmed }) => [removed, confirmed]), [
    ["codegraph_get_architecture", true],
    ["codegraph_search_graph", false],
  ]);
  assert.deepEqual(autoPrune.rounds.map(({ check }) => check?.overall.tasksBetter), [1, 2]);
  assert.deepEqual(autoPrune.removed, ["codegraph_get_architecture"]);
});

test("when nothing helps, everything goes, at 20 extra calls per task and with the largest seed", async () => {
  const { autoPrune, calls } = await run({ knows: () => true, seed: 0xffffffff });
  assert.deepEqual(autoPrune.remaining, []);
  assert.equal(autoPrune.rounds.length, COMPONENTS.length);
  assert.equal(calls, tasks.length * (ARMS.length + 20));
});
