import { createSeededRandom } from "../../../seeded-random.js";
import { bootstrapMeanConfidenceInterval } from "../../../stats/bootstrap.js";
import { COMPONENTS, type ComponentId, FULL_ARM, withoutArm } from "./arms.js";
import type { Sample } from "./runner.js";
import { SUITES, type SuiteId } from "./tasks.js";

const ANSWER_MARKER = "answer:";

function normalize(text: string): string {
  const bare = text.replaceAll("`", "").replaceAll("*", "").replaceAll('"', "").replaceAll("()", "").trim().toLowerCase();
  return bare.endsWith(".") ? bare.slice(0, -1) : bare;
}

/** Exact match on the last ANSWER line. A reply without one is wrong in every arm. */
export function isCorrect(reply: string, gold: string): boolean {
  const at = reply.toLowerCase().lastIndexOf(ANSWER_MARKER);
  if (at < 0) return false;
  const [line] = reply.slice(at + ANSWER_MARKER.length).trimStart().split("\n");
  return normalize(line) === normalize(gold);
}

export interface Comparison {
  /** Tasks, not calls: trials of one task are averaged because they are not independent. */
  tasks: number;
  accuracyDelta: number;
  accuracyCi: { lower: number; upper: number };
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
  return {
    tasks: accuracy.length,
    accuracyDelta: mean(accuracy),
    accuracyCi: { lower, upper },
    inputTokenDelta: mean(pairedDeltas(samples, candidate, baseline, "inputTokens")),
    outputTokenDelta: mean(pairedDeltas(samples, candidate, baseline, "outputTokens")),
    scaffoldMsDelta: mean(pairedDeltas(samples, candidate, baseline, "scaffoldMs")),
    modelMsDelta: mean(pairedDeltas(samples, candidate, baseline, "modelMs")),
  };
}

export type Verdict = "keep" | "gate" | "prune" | "inconclusive";

export interface Recommendation {
  component: ComponentId;
  verdict: Verdict;
  reason: string;
  /** Suites to load the component for. Set only for `gate`. */
  onlyFor?: SuiteId[];
  overall: Comparison;
  suites: Partial<Record<SuiteId, Comparison>>;
}

export interface PruningAdvice {
  recommendations: Recommendation[];
  /** The one component to remove before running again, or null if none earned a `prune`. */
  pruneFirst: ComponentId | null;
}

function judge(
  overall: Comparison,
  suites: Partial<Record<SuiteId, Comparison>>,
  margin: number,
): Pick<Recommendation, "verdict" | "reason" | "onlyFor"> {
  const entries = SUITES.flatMap((suite) => {
    const result = suites[suite];
    return result ? [{ suite, result }] : [];
  });
  const helps = entries.filter(({ result }) => result.accuracyCi.lower > 0).map(({ suite }) => suite);
  const drags = entries.filter(
    ({ suite, result }) => !helps.includes(suite) && (result.inputTokenDelta > 0 || result.accuracyCi.upper < 0),
  );
  if (helps.length > 0 && drags.length > 0) {
    return {
      verdict: "gate",
      onlyFor: helps,
      reason: `raises accuracy on ${helps.join(", ")}; adds cost without a shown gain on ${drags.map(({ suite }) => suite).join(", ")}`,
    };
  }
  if (helps.length > 0 || overall.accuracyCi.lower > 0) return { verdict: "keep", reason: "raises accuracy" };
  if (overall.accuracyCi.upper < 0) return { verdict: "prune", reason: "lowers accuracy" };
  const largestGain = Math.max(...entries.map(({ result }) => result.accuracyDelta));
  if (overall.accuracyCi.upper <= margin && largestGain <= margin && overall.inputTokenDelta > 0) {
    return {
      verdict: "prune",
      reason: `any accuracy gain is at most ${margin}, for ${Math.round(overall.inputTokenDelta)} extra input tokens per task`,
    };
  }
  return { verdict: "inconclusive", reason: "these tasks cannot rule a useful gain in or out; run more tasks" };
}

/**
 * Judges each component by what the full stack loses without it. Two components that
 * cover for each other can both look removable, so only `pruneFirst` is safe to act on
 * before running again.
 */
export function recommend(samples: readonly Sample[], options: { margin: number; seed: number }): PruningAdvice {
  const recommendations = COMPONENTS.flatMap((component): Recommendation[] => {
    const compare = (rows: readonly Sample[]) => compareArms(rows, FULL_ARM, withoutArm(component), options.seed);
    const overall = compare(samples);
    if (!overall) return [];
    const suites: Partial<Record<SuiteId, Comparison>> = {};
    for (const suite of SUITES) {
      const result = compare(samples.filter((sample) => sample.suite === suite));
      if (result) suites[suite] = result;
    }
    return [{ component, ...judge(overall, suites, options.margin), overall, suites }];
  });
  const [first] = recommendations
    .filter(({ verdict }) => verdict === "prune")
    .sort((a, b) => b.overall.inputTokenDelta - a.overall.inputTokenDelta || a.component.localeCompare(b.component));
  return { recommendations, pruneFirst: first?.component ?? null };
}
