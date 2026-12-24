import { runWithBenchmarkPhaseTimeout } from "../../../adapters/timeout-guard.js";
import type { LlmProvider } from "../../../providers/types.js";
import { createSeededRandom, shuffled } from "../../../seeded-random.js";
import { ARMS, type Arm } from "./arms.js";
import type { TaskScaffold } from "./scaffold.js";
import { isCorrect } from "./score.js";
import type { AblationTask, SuiteId } from "./tasks.js";

/** Identical in every arm, and silent about scaffolding, so the control is not told to give up. */
export const SYSTEM_PROMPT = [
  "Answer the question about a software team and its code, using anything in the message that helps.",
  "Finish with one line in the form ANSWER: <only the name, code or number>.",
  "If the answer cannot be determined, finish with ANSWER: unknown.",
].join(" ");

export interface Sample {
  taskId: string;
  suite: SuiteId;
  trial: number;
  arm: string;
  correct: number;
  inputTokens: number;
  outputTokens: number;
  scaffoldMs: number;
  modelMs: number;
}

export interface ExcludedBlock {
  taskId: string;
  trial: number;
  arm: string;
  reason: string;
}

/** The tool output an arm adds to the prompt. */
export function scaffoldText(arm: Arm, scaffold: TaskScaffold): string {
  return arm.components
    .filter((id) => scaffold[id].text.length > 0)
    .map((id) => `### ${id}\n${scaffold[id].text}`)
    .join("\n\n");
}

/** How long an agent waits for an arm's tools when it calls them one after the other. */
export function scaffoldLatency(arm: Arm, scaffold: TaskScaffold): number {
  return arm.components.reduce((sum, id) => sum + (scaffold[id].latencyMs ?? 0), 0);
}

export function buildPrompt(task: AblationTask, arm: Arm, scaffold: TaskScaffold): string {
  const context = scaffoldText(arm, scaffold);
  return [
    ...(task.source ? [`SOURCE FILES:\n${task.source}`] : []),
    ...(context ? [`TOOL OUTPUT:\n${context}`] : []),
    `QUESTION: ${task.question}`,
  ].join("\n\n");
}

/**
 * Every task and trial runs all arms back to back in a seeded random order. If one arm
 * fails, that whole block is dropped from every arm, so comparisons stay paired.
 */
export async function runArms(options: {
  provider: Pick<LlmProvider, "complete">;
  tasks: readonly AblationTask[];
  scaffolds: ReadonlyMap<string, TaskScaffold>;
  arms?: readonly Arm[];
  trials: number;
  seed: number;
  callTimeoutMs: number;
}): Promise<{ samples: Sample[]; excluded: ExcludedBlock[]; attempts: number }> {
  const { provider, tasks, scaffolds, arms = ARMS, trials, seed, callTimeoutMs } = options;
  const rng = createSeededRandom(seed);
  const samples: Sample[] = [];
  const excluded: ExcludedBlock[] = [];
  let attempts = 0;
  for (let trial = 0; trial < trials; trial += 1) {
    for (const task of shuffled(rng, tasks)) {
      const scaffold = scaffolds.get(task.id);
      if (!scaffold) throw new Error(`No scaffold was collected for task ${task.id}`);
      const block: Sample[] = [];
      for (const arm of shuffled(rng, arms)) {
        try {
          attempts += 1;
          // HTTP providers stop their own timer when the headers arrive, so a reply that never ends needs this one.
          const completion = await runWithBenchmarkPhaseTimeout("model call", callTimeoutMs, (signal) =>
            provider.complete(buildPrompt(task, arm, scaffold), {
              systemPrompt: SYSTEM_PROMPT,
              temperature: 0,
              maxTokens: 1024,
              signal,
            }));
          // Providers turn a missing count into 0, which would score the call as free.
          if (!(completion.tokens.input > 0)) throw new Error("provider reported no input token count");
          if (completion.text.length > 0 && !(completion.tokens.output > 0)) {
            throw new Error("provider reported no output token count");
          }
          block.push({
            taskId: task.id,
            suite: task.suite,
            trial,
            arm: arm.id,
            correct: isCorrect(completion.text, task.gold) ? 1 : 0,
            inputTokens: completion.tokens.input,
            outputTokens: completion.tokens.output,
            scaffoldMs: scaffoldLatency(arm, scaffold),
            modelMs: completion.latencyMs,
          });
        } catch (error) {
          excluded.push({
            taskId: task.id,
            trial,
            arm: arm.id,
            reason: error instanceof Error ? error.message : String(error),
          });
          break;
        }
      }
      if (block.length === arms.length) samples.push(...block);
    }
  }
  return { samples, excluded, attempts };
}
