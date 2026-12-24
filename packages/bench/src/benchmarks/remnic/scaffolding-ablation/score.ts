import { createSeededRandom } from "../../../seeded-random.js";
import { bootstrapMeanConfidenceInterval } from "../../../stats/bootstrap.js";
import { COMPONENTS, type ComponentId, withoutArm } from "./arms.js";
import type { Sample } from "./runner.js";
import { SUITES, type SuiteId } from "./tasks.js";

/** A gain or loss counts only if the tasks that changed would split this unevenly by chance less often than this. */
const SIGNIFICANCE = 0.05;

function normalize(text: string): string {
  const bare = text.replaceAll("`", "").replaceAll("*", "").replaceAll('"', "").replaceAll("()", "").trim().toLowerCase();
  return bare.endsWith(".") ? bare.slice(0, -1) : bare;
}

/** Exact match on the last ANSWER line. A reply without one is wrong in every arm. */
export function isCorrect(reply: string, gold: string): boolean {
  const marker = [...reply.matchAll(/answer:/gi)].at(-1);
  if (!marker) return false;
  const [line] = reply.slice(marker.index + marker[0].length).trimStart().split("\n");
  return normalize(line) === normalize(gold);
}

/** Exact two-sided sign test: how often a fair coin splits the changed tasks at least this unevenly. */
function signTest(better: number, worse: number): number {
  const changed = better + worse;
  let ways = 1;
  let tail = 0;
  for (let k = 0; k <= Math.min(better, worse); k += 1) {
    tail += ways;
    ways = (ways * (changed - k)) / (k + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** changed);
}

export interface Comparison {
  /** Tasks, not calls: trials of one task are averaged because they are not independent. */
  tasks: number;
  accuracyDelta: number;
  accuracyCi: { lower: number; upper: number };
  tasksBetter: number;
  tasksWorse: number;
  /** Exact, unlike the bootstrap interval, which is too narrow when only a few tasks changed. */
  signTestP: number;
  inputTokenDelta: number;
  outputTokenDelta: number;
  scaffoldMsDelta: number;
  modelMsDelta: number;
}

type Metric = "correct" | "inputTokens" | "outputTokens" | "scaffoldMs" | "modelMs";

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function taskMeans(samples: readonly Sample[], arm: string, metric: Metric): Map<string, number> {
  const byTask = new Map<string, number[]>();
  for (const sample of samples) {
    if (sample.arm !== arm) continue;
    byTask.set(sample.taskId, [...(byTask.get(sample.taskId) ?? []), sample[metric]]);
  }
  return new Map([...byTask].map(([taskId, values]) => [taskId, mean(values)]));
}

function pairedDeltas(samples: readonly Sample[], candidate: string, baseline: string, metric: Metric): number[] {
  const left = taskMeans(samples, candidate, metric);
  const right = taskMeans(samples, baseline, metric);
  return [...left].map(([taskId, value]) => {
    const other = right.get(taskId);
    if (other === undefined) throw new Error(`Task ${taskId} has no ${baseline} result to pair with ${candidate}`);
    return value - other;
  });
}

/** Candidate minus baseline, paired by task. Null when no complete block survived. */
export function compareArms(
  samples: readonly Sample[],
  candidate: string,
  baseline: string,
  seed: number,
): Comparison | null {
  const accuracy = pairedDeltas(samples, candidate, baseline, "correct");
  if (accuracy.length === 0) return null;
  // Bootstrapping all-zero deltas gives [0, 0], which reads as certainty. With no change seen
  // in n tasks, up to about 3/n of tasks could still change (the rule of three).
  const unseen = Math.min(1, 3 / accuracy.length);
  const { lower, upper } = accuracy.every((delta) => delta === 0)
    ? { lower: -unseen, upper: unseen }
    : bootstrapMeanConfidenceInterval(accuracy, { random: createSeededRandom(seed) });
  const tasksBetter = accuracy.filter((delta) => delta > 0).length;
  const tasksWorse = accuracy.filter((delta) => delta < 0).length;
  return {
    tasks: accuracy.length,
    accuracyDelta: mean(accuracy),
    accuracyCi: { lower, upper },
    tasksBetter,
    tasksWorse,
    signTestP: signTest(tasksBetter, tasksWorse),
    inputTokenDelta: mean(pairedDeltas(samples, candidate, baseline, "inputTokens")),
    outputTokenDelta: mean(pairedDeltas(samples, candidate, baseline, "outputTokens")),
    scaffoldMsDelta: mean(pairedDeltas(samples, candidate, baseline, "scaffoldMs")),
    modelMsDelta: mean(pairedDeltas(samples, candidate, baseline, "modelMs")),
  };
}

export type Verdict = "keep" | "gate" | "prune" | "inconclusive";

export interface Judgement {
  verdict: Verdict;
  reason: string;
  /** Suites to load the component for. Set only for `gate`. */
  onlyFor?: SuiteId[];
  overall: Comparison;
  suites: Partial<Record<SuiteId, Comparison>>;
}

export interface Recommendation extends Judgement {
  component: ComponentId;
}

export interface PruningAdvice {
  recommendations: Recommendation[];
  /** The one component to remove before running again, or null if none earned a `prune`. */
  pruneFirst: ComponentId | null;
}

/** Both have to agree: the interval on the size of the change, and the exact test on its direction. */
function provenChange({ accuracyCi, signTestP }: Comparison): "gain" | "loss" | null {
  if (signTestP >= SIGNIFICANCE) return null;
  if (accuracyCi.lower > 0) return "gain";
  return accuracyCi.upper < 0 ? "loss" : null;
}

function judge(
  overall: Comparison,
  suites: Partial<Record<SuiteId, Comparison>>,
  margin: number,
): Pick<Judgement, "verdict" | "reason" | "onlyFor"> {
  const entries = SUITES.flatMap((suite) => {
    const result = suites[suite];
    return result ? [{ suite, result }] : [];
  });
  const helps = entries.filter(({ result }) => provenChange(result) === "gain").map(({ suite }) => suite);
  const drags = entries.filter(
    ({ suite, result }) => !helps.includes(suite) && (result.inputTokenDelta > 0 || provenChange(result) === "loss"),
  );
  if (helps.length > 0 && drags.length > 0) {
    return {
      verdict: "gate",
      onlyFor: helps,
      reason: `raises accuracy on ${helps.join(", ")}; adds cost without a shown gain on ${drags.map(({ suite }) => suite).join(", ")}`,
    };
  }
  const change = provenChange(overall);
  if (helps.length > 0 || change === "gain") return { verdict: "keep", reason: "raises accuracy" };
  if (change === "loss") return { verdict: "prune", reason: "lowers accuracy" };
  const largestGain = Math.max(...entries.map(({ result }) => result.accuracyDelta));
  if (overall.accuracyCi.upper <= margin && largestGain <= margin && overall.inputTokenDelta > 0) {
    return {
      verdict: "prune",
      reason: `any accuracy gain is at most ${margin}, for ${Math.round(overall.inputTokenDelta)} extra input tokens per task`,
    };
  }
  return { verdict: "inconclusive", reason: "these tasks cannot rule a useful gain in or out; run more tasks" };
}

/** Judges whatever separates two arms by what `stack` loses without it. Null when no complete block survived. */
export function judgeRemoval(
  samples: readonly Sample[],
  stack: string,
  without: string,
  options: { margin: number; seed: number },
): Judgement | null {
  const overall = compareArms(samples, stack, without, options.seed);
  if (!overall) return null;
  const suites: Partial<Record<SuiteId, Comparison>> = {};
  for (const suite of SUITES) {
    const result = compareArms(samples.filter((sample) => sample.suite === suite), stack, without, options.seed);
    if (result) suites[suite] = result;
  }
  return { ...judge(overall, suites, options.margin), overall, suites };
}

/** Tasks that `stack` answers worse than `without` does. */
export function harmedTasks(samples: readonly Sample[], stack: string, without: string): Set<string> {
  const other = taskMeans(samples, without, "correct");
  return new Set([...taskMeans(samples, stack, "correct")]
    .filter(([taskId, value]) => value < (other.get(taskId) ?? value))
    .map(([taskId]) => taskId));
}

/**
 * Judges each component by what the stack loses without it. The stack is the full one minus
 * `removed`. Two components that cover for each other can both look removable, so only
 * `pruneFirst` is safe to act on before running again.
 */
export function recommend(
  samples: readonly Sample[],
  options: { margin: number; seed: number },
  removed: readonly ComponentId[] = [],
): PruningAdvice {
  const recommendations = COMPONENTS.filter((id) => !removed.includes(id)).flatMap((component): Recommendation[] => {
    const judgement = judgeRemoval(samples, withoutArm(...removed), withoutArm(...removed, component), options);
    return judgement ? [{ component, ...judgement }] : [];
  });
  const [first] = recommendations
    .filter(({ verdict }) => verdict === "prune")
    .sort((a, b) => b.overall.inputTokenDelta - a.overall.inputTokenDelta || a.component.localeCompare(b.component));
  return { recommendations, pruneFirst: first?.component ?? null };
}
