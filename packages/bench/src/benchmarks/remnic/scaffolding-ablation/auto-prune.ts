import { COMPONENTS, type ComponentId, stackWithout } from "./arms.js";
import { type ExcludedBlock, runArms, type Sample } from "./runner.js";
import { type Judgement, judgeRemoval, type PruningAdvice, type Recommendation, recommend } from "./score.js";

export interface PruneRound {
  /** The component this round took out, on top of the removals already confirmed. */
  removed: ComponentId;
  /** The full stack against the stack without every removal so far, on new calls. Null if no task survived. */
  check: Judgement | null;
  /** False puts the component back and ends the search. */
  confirmed: boolean;
  /** Advice for the components still in the stack, from the same calls. */
  recommendations: Recommendation[];
  excluded: ExcludedBlock[];
}

export interface AutoPruneReport {
  /** Confirmed removals, in order. */
  removed: ComponentId[];
  remaining: ComponentId[];
  rounds: PruneRound[];
}

/**
 * Removes one component at a time, starting from the advice of the main run. Every removal is
 * checked on new calls, and always against the full stack, because several losses that are each
 * within the margin can add up to more than the margin.
 */
export async function autoPrune(
  options: Omit<Parameters<typeof runArms>[0], "arms"> & { margin: number; advice: PruningAdvice },
): Promise<{ autoPrune: AutoPruneReport; roundSamples: Sample[][]; attempts: number }> {
  const { margin, seed, advice, ...run } = options;
  const full = stackWithout([]);
  const rounds: PruneRound[] = [];
  const roundSamples: Sample[][] = [];
  let removed: ComponentId[] = [];
  let attempts = 0;
  let next = advice.pruneFirst;
  while (next !== null) {
    const trial = [...removed, next];
    const stack = stackWithout(trial);
    const arms = [full, stack, ...stack.components.map((component) => stackWithout([...trial, component]))];
    // A new order each round. Wraps, because the largest seed is also the largest the generator takes.
    const result = await runArms({ ...run, arms, seed: (seed + rounds.length + 1) % 2 ** 32 });
    attempts += result.attempts;
    roundSamples.push(result.samples);
    const check = judgeRemoval(result.samples, full.id, stack.id, { margin, seed });
    const confirmed = check?.verdict === "prune";
    const { recommendations, pruneFirst } = recommend(result.samples, { margin, seed }, trial);
    rounds.push({ removed: next, check, confirmed, recommendations, excluded: result.excluded });
    if (!confirmed) break;
    removed = trial;
    next = pruneFirst;
  }
  return {
    autoPrune: { removed, remaining: COMPONENTS.filter((id) => !removed.includes(id)), rounds },
    roundSamples,
    attempts,
  };
}
