import type { LlmProvider } from "../../../providers/types.js";
import { ARMS, type ComponentId, ZERO_ARM } from "./arms.js";
import { type AutoPruneReport, autoPrune } from "./auto-prune.js";
import { type DragReport, diagnoseDrag } from "./drag.js";
import { type LatencySummary, summarizeLatency } from "./latency.js";
import { type RetrievalReport, scoreRetrieval } from "./retrieval.js";
import { type ExcludedBlock, runArms, type Sample, scaffoldLatency, scaffoldText } from "./runner.js";
import type { TaskScaffold } from "./scaffold.js";
import { type Comparison, compareArms, type Recommendation, recommend } from "./score.js";
import { type AblationTask, SUITES, type SuiteId } from "./tasks.js";

const NOTES = [
  "The memory and code-unseen answers exist only in the scaffolding, so a gain over zero there shows the fact was delivered, not a general lift.",
  "Read accuracy per suite. An average across suites depends on the suite mix.",
  "Not measured: tokens spent on tool definitions, and the turns an agent spends deciding which tool to call.",
  "Verdicts are not corrected for the number of comparisons (5 components in 4 suites). Before acting on one, look at tasksBetter and tasksWorse, and repeat the run with another seed.",
  "Component latency comes from a store with a handful of memories and a small repository. For recall latency at scale, run bench:recall-concurrency.",
  "p99 is null below 100 calls. Tools are never called twice for one task to fill the gap, because recall answers a repeated query faster. For a p99 of every component, use --tasks-per-suite 50.",
  "recallAtK is measured in a store that holds one fact per memory task, so a larger --tasks-per-suite makes it harder.",
  "drag.suspects needs no model and is not a verdict: two components that deliver the same answer are both listed.",
];

interface ComponentUse {
  calls: number;
  callsWithOutput: number;
  /** Over every call, because an agent also waits for a call that finds nothing. Null without calls. */
  latencyMs: LatencySummary | null;
}

interface ArmLatency {
  arm: string;
  /** Per task: every tool call of the arm, one after the other. */
  scaffoldMs: LatencySummary | null;
  /** Per scored model call. Null without a model. */
  modelMs: LatencySummary | null;
}

export interface AblationReport {
  schemaVersion: 1;
  mode: "dry-run" | "live";
  model: string | null;
  seed: number;
  trials: number;
  margin: number;
  tasks: number;
  /** Calls a live run makes when nothing fails, before any auto-prune round. */
  plannedModelCalls: number;
  /** Calls made, failed, excluded and auto-prune ones included. A provider's own retries are not counted. */
  modelCalls: number;
  components: Record<ComponentId, ComponentUse>;
  armLatency: ArmLatency[];
  retrieval: RetrievalReport;
  /**
   * Measured without a model: what each arm adds, and the share of tasks whose answer is in it.
   * Null for self-contained tasks, where a small number could only match by accident.
   */
  delivery: { arm: string; suite: SuiteId; estimatedTokens: number; answerInContext: number | null }[];
  /** Null in a dry run: accuracy cannot be known without a model. */
  vsZero: ({ arm: string; suite: SuiteId } & Comparison)[] | null;
  recommendations: Recommendation[] | null;
  pruneFirst: ComponentId | null;
  drag: DragReport;
  /** Null unless --auto-prune is set. */
  autoPrune: AutoPruneReport | null;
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
  /** Ignored without a provider. */
  pruneRounds?: boolean;
}): Promise<{ report: AblationReport; samples: Sample[]; autoPruneSamples: Sample[][] }> {
  const { tasks, scaffolds, provider, model, trials, seed, margin, callTimeoutMs, pruneRounds = false } = options;
  const collected = tasks.map((task) => {
    const scaffold = scaffolds.get(task.id);
    if (!scaffold) throw new Error(`No scaffold was collected for task ${task.id}`);
    return { task, scaffold };
  });
  const component = (id: ComponentId): ComponentUse => {
    const blocks = collected.map(({ scaffold }) => scaffold[id]);
    const latencies = blocks.flatMap(({ latencyMs }) => latencyMs ?? []);
    return {
      calls: latencies.length,
      callsWithOutput: blocks.filter(({ text }) => text.length > 0).length,
      latencyMs: summarizeLatency(latencies),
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
  const advice = recommend(samples, { margin, seed });
  const pruned = provider && pruneRounds
    ? await autoPrune({ provider, tasks, scaffolds, trials, seed, callTimeoutMs, margin, advice })
    : null;

  return {
    samples,
    autoPruneSamples: pruned?.roundSamples ?? [],
    report: {
      schemaVersion: 1,
      mode: provider ? "live" : "dry-run",
      model,
      seed,
      trials,
      margin,
      tasks: tasks.length,
      plannedModelCalls: tasks.length * trials * ARMS.length,
      modelCalls: attempts + (pruned?.attempts ?? 0),
      components: {
        memory_recall: component("memory_recall"),
        codegraph_search_graph: component("codegraph_search_graph"),
        codegraph_trace_path: component("codegraph_trace_path"),
        codegraph_get_snippet: component("codegraph_get_snippet"),
        codegraph_get_architecture: component("codegraph_get_architecture"),
      },
      armLatency: ARMS.map((arm) => ({
        arm: arm.id,
        scaffoldMs: summarizeLatency(collected.map(({ scaffold }) => scaffoldLatency(arm, scaffold))),
        modelMs: summarizeLatency(samples.filter((sample) => sample.arm === arm.id).map(({ modelMs }) => modelMs)),
      })),
      retrieval: scoreRetrieval(collected),
      delivery,
      vsZero: provider ? vsZero : null,
      recommendations: provider ? advice.recommendations : null,
      pruneFirst: advice.pruneFirst,
      drag: diagnoseDrag(collected, provider && samples),
      autoPrune: pruned?.autoPrune ?? null,
      excluded,
      notes: NOTES,
    },
  };
}
