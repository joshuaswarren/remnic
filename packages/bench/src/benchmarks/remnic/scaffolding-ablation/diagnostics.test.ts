import assert from "node:assert/strict";
import test from "node:test";
import { ARMS, COMPONENTS, withoutArm } from "./arms.js";
import { diagnoseDrag } from "./drag.js";
import { summarizeLatency } from "./latency.js";
import { scoreRetrieval } from "./retrieval.js";
import type { Sample } from "./runner.js";
import type { TaskScaffold } from "./scaffold.js";
import { type AblationTask, buildFixture } from "./tasks.js";

const { tasks } = buildFixture(4, 1);

function collect(change: (task: AblationTask) => Partial<TaskScaffold>) {
  const idle = { text: "", latencyMs: null };
  return tasks.map((task) => ({
    task,
    scaffold: {
      memory_recall: idle,
      codegraph_search_graph: idle,
      codegraph_trace_path: idle,
      codegraph_get_snippet: idle,
      codegraph_get_architecture: idle,
      ...change(task),
    },
  }));
}

test("percentiles are nearest-rank, and p99 needs 100 calls", () => {
  const upTo = (count: number) => Array.from({ length: count }, (_, i) => count - i);
  assert.deepEqual(summarizeLatency(upTo(100)), { p50: 50, p95: 95, p99: 99, max: 100 });
  assert.deepEqual(summarizeLatency(upTo(99)), { p50: 50, p95: 95, p99: null, max: 99 });
  assert.equal(summarizeLatency([]), null);
});

test("recall@k follows the rank of the stored memory and skips tasks without one", () => {
  const ranked = [["want"], ["a", "want"], ["a", "b", "want"], ["a", "b", "c", "d"]];
  const report = scoreRetrieval(collect((task) => {
    if (task.suite !== "memory") return {};
    const ids = ranked[Number(task.id.replace("memory-", ""))];
    return { memory_recall: { text: "x", latencyMs: 1, retrieval: { ids, wanted: "want" } } };
  }));
  assert.deepEqual(report, {
    tasks: 4,
    recallAtK: [{ k: 1, recall: 0.25 }, { k: 2, recall: 0.5 }, { k: 4, recall: 0.75 }],
    missed: ["memory-3"],
  });
  assert.deepEqual(scoreRetrieval(collect(() => ({}))), { tasks: 0, recallAtK: [], missed: [] });
});

test("a component that never brings an answer of its own is a suspect", () => {
  const { rows, suspects } = diagnoseDrag(collect((task) => task.symbol === undefined ? {} : {
    codegraph_trace_path: { text: `caller ${task.gold}`, latencyMs: 1 },
    codegraph_get_snippet: { text: "x".repeat(400), latencyMs: 1 },
  }), null);
  // recall and search_graph add no text at all, so they cost nothing and are not suspects.
  assert.deepEqual(suspects, ["codegraph_get_snippet"]);
  const row = (component: string, suite: string) => rows.find((entry) => entry.component === component && entry.suite === suite);
  assert.equal(row("codegraph_trace_path", "code-unseen")?.onlySource, 1);
  // Here every arm is shown the source files, so the answer is in the prompt anyway.
  assert.equal(row("codegraph_trace_path", "code-in-prompt")?.onlySource, 0);
  assert.equal(row("codegraph_trace_path", "self-contained")?.onlySource, null);
  // 400 characters, plus the heading and the separator before the block.
  assert.equal(row("codegraph_get_snippet", "code-unseen")?.addedTokens, (400 + "\n\n### codegraph_get_snippet\n".length) / 4);
  assert.ok(rows.every(({ harmedTasks }) => harmedTasks === null));
});

test("two components that repeat each other are both suspects", () => {
  const { suspects } = diagnoseDrag(collect((task) => task.symbol === undefined ? {} : {
    codegraph_search_graph: { text: `caller ${task.gold}`, latencyMs: 1 },
    codegraph_trace_path: { text: `caller ${task.gold}`, latencyMs: 1 },
  }), null);
  assert.deepEqual(suspects, ["codegraph_search_graph", "codegraph_trace_path"]);
});

test("the tasks a component harms are listed by name", () => {
  const samples = tasks.flatMap((task) => ARMS.map((arm): Sample => ({
    taskId: task.id,
    suite: task.suite,
    trial: 0,
    arm: arm.id,
    // Only without the snippet tool is memory-1 answered.
    correct: task.id === "memory-1" && arm.id !== withoutArm("codegraph_get_snippet") ? 0 : 1,
    inputTokens: 1,
    outputTokens: 1,
    scaffoldMs: 0,
    modelMs: 1,
  })));
  const { rows } = diagnoseDrag(collect(() => ({})), samples);
  assert.equal(rows.length, COMPONENTS.length * 4);
  for (const { component, suite, harmedTasks } of rows) {
    assert.deepEqual(harmedTasks, component === "codegraph_get_snippet" && suite === "memory" ? ["memory-1"] : []);
  }
});
