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
];

export interface AblationReport {
  schemaVersion: 1;
  mode: "dry-run" | "live";
  model: string | null;
  seed: number;
  trials: number;
  margin: number;
  tasks: number;
  modelCalls: number;
  components: Record<ComponentId, { meanLatencyMs: number; tasksWithOutput: number }>;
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
}): Promise<{ report: AblationReport; samples: Sample[] }> {
  const { tasks, scaffolds, provider, model, trials, seed, margin } = options;
  const collected = tasks.map((task) => {
    const scaffold = scaffolds.get(task.id);
    if (!scaffold) throw new Error(`No scaffold was collected for task ${task.id}`);
    return { task, scaffold };
  });
  const component = (id: ComponentId) => {
    const used = collected.map(({ scaffold }) => scaffold[id]).filter(({ text }) => text.length > 0);
    const total = used.reduce((sum, { latencyMs }) => sum + latencyMs, 0);
    return { meanLatencyMs: used.length === 0 ? 0 : total / used.length, tasksWithOutput: used.length };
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

  const { samples, excluded } = provider
    ? await runArms({ provider, tasks, scaffolds, trials, seed })
    : { samples: [], excluded: [] };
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
      modelCalls: tasks.length * trials * ARMS.length,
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
