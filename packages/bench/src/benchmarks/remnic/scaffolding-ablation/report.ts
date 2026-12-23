import type { LlmProvider } from "../../../providers/types.js";
import { ARMS, type ComponentId, ZERO_ARM } from "./arms.js";
import { type ExcludedBlock, runArms, type Sample, scaffoldText } from "./runner.js";
import type { TaskScaffold } from "./scaffold.js";
import { type Comparison, compareArms, type Recommendation, recommend } from "./score.js";
import { type AblationTask, SUITES, type SuiteId } from "./tasks.js";

const NOTES = [
  "The memory and code-unseen answers exist only in the scaffolding, so a gain over zero there shows the fact was delivered, not a general lift.",
  "Read accuracy per suite. An average across suites depends on the suite mix.",
  "Not measured: tokens spent on tool definitions, and the turns an agent spends deciding which tool to call.",
  "Verdicts are not corrected for the number of comparisons (5 components in 4 suites). Before acting on one, look at tasksBetter and tasksWorse, and repeat the run with another seed.",
  "Component latency comes from a store with a handful of memories and a small repository. For recall latency at scale, run bench:recall-concurrency.",
];

interface ComponentUse {
  calls: number;
  callsWithOutput: number;
  /** Over every call, because an agent also waits for a call that finds nothing. Null without calls. */
  latencyMs: { p50: number; p95: number; max: number } | null;
}

export interface AblationReport {
  schemaVersion: 1;
  mode: "dry-run" | "live";
  model: string | null;
  seed: number;
  trials: number;
  margin: number;
  tasks: number;
  /** Calls a live run makes when nothing fails. */
  plannedModelCalls: number;
  /** Calls made, failed and excluded ones included. A provider's own retries are not counted. */
  modelCalls: number;
  components: Record<ComponentId, ComponentUse>;
  /**
   * Measured without a model: what each arm adds, and the share of tasks whose answer is in it.
   * Null for self-contained tasks, where a small number could only match by accident.
   */
  delivery: { arm: string; suite: SuiteId; estimatedTokens: number; answerInContext: number | null }[];
  /** Null in a dry run: accuracy cannot be known without a model. */
  vsZero: ({ arm: string; suite: SuiteId } & Comparison)[] | null;
  recommendations: Recommendation[] | null;
  pruneFirst: ComponentId | null;
  excluded: ExcludedBlock[];
  notes: string[];
}

export async function buildReport(options: {
  tasks: readonly AblationTask[];
  scaffolds: ReadonlyMap<string, TaskScaffold>;
  provider: Pick<LlmProvider, "complete"> | null;
  model: string | null;
  trials: number;
  seed: number;
  margin: number;
  callTimeoutMs: number;
}): Promise<{ report: AblationReport; samples: Sample[] }> {
  const { tasks, scaffolds, provider, model, trials, seed, margin, callTimeoutMs } = options;
  const collected = tasks.map((task) => {
    const scaffold = scaffolds.get(task.id);
    if (!scaffold) throw new Error(`No scaffold was collected for task ${task.id}`);
    return { task, scaffold };
  });
  const component = (id: ComponentId): ComponentUse => {
    const blocks = collected.map(({ scaffold }) => scaffold[id]);
    const sorted = blocks.flatMap(({ latencyMs }) => latencyMs ?? []).sort((a, b) => a - b);
    const nearestRank = (share: number) => sorted[Math.ceil(share * sorted.length) - 1];
    return {
      calls: sorted.length,
      callsWithOutput: blocks.filter(({ text }) => text.length > 0).length,
      latencyMs: sorted.length === 0 ? null : { p50: nearestRank(0.5), p95: nearestRank(0.95), max: nearestRank(1) },
    };
  };
  const delivery = ARMS.flatMap((arm) =>
    SUITES.map((suite) => {
      const rows = collected
        .filter(({ task }) => task.suite === suite)
        .map(({ task, scaffold }) => ({ text: scaffoldText(arm, scaffold), gold: task.gold }));
      return {
        arm: arm.id,
        suite,
        estimatedTokens: rows.reduce((sum, { text }) => sum + Math.ceil(text.length / 4), 0) / rows.length,
        answerInContext: suite === "self-contained"
          ? null
          : rows.filter(({ text, gold }) => text.includes(gold)).length / rows.length,
      };
    }));

  const { samples, excluded, attempts } = provider
    ? await runArms({ provider, tasks, scaffolds, trials, seed, callTimeoutMs })
    : { samples: [], excluded: [], attempts: 0 };
  const vsZero = ARMS.filter(({ id }) => id !== ZERO_ARM).flatMap(({ id }) =>
    SUITES.flatMap((suite) => {
      const result = compareArms(samples.filter((sample) => sample.suite === suite), id, ZERO_ARM, seed);
      return result ? [{ arm: id, suite, ...result }] : [];
    }));
  const { recommendations, pruneFirst } = recommend(samples, { margin, seed });

  return {
    samples,
    report: {
      schemaVersion: 1,
      mode: provider ? "live" : "dry-run",
      model,
      seed,
      trials,
      margin,
      tasks: tasks.length,
      plannedModelCalls: tasks.length * trials * ARMS.length,
      modelCalls: attempts,
      components: {
        memory_recall: component("memory_recall"),
        codegraph_search_graph: component("codegraph_search_graph"),
        codegraph_trace_path: component("codegraph_trace_path"),
        codegraph_get_snippet: component("codegraph_get_snippet"),
        codegraph_get_architecture: component("codegraph_get_architecture"),
      },
      delivery,
      vsZero: provider ? vsZero : null,
      recommendations: provider ? recommendations : null,
      pruneFirst,
      excluded,
      notes: NOTES,
    },
  };
}
