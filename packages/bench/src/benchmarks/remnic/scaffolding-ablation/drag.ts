import { COMPONENTS, type ComponentId, stackWithout } from "./arms.js";
import { buildPrompt, type Sample } from "./runner.js";
import type { TaskScaffold } from "./scaffold.js";
import { harmedTasks } from "./score.js";
import { type AblationTask, SUITES, type SuiteId } from "./tasks.js";

export interface DragRow {
  component: ComponentId;
  suite: SuiteId;
  /** Average per task, estimated from the text the component adds to the full stack. */
  addedTokens: number;
  /**
   * Share of tasks whose answer leaves the prompt when only this component is removed.
   * Null for self-contained tasks, where a small number could only match by accident.
   */
  onlySource: number | null;
  /** Tasks the full stack answers worse than the stack without this component. Null without a model. */
  harmedTasks: string[] | null;
}

export interface DragReport {
  rows: DragRow[];
  /**
   * Components that add text but are never the only source of an answer. These are the ones to
   * test first, not a verdict: two components that repeat each other are both listed.
   */
  suspects: ComponentId[];
}

/** Where each component costs prompt space without being needed. `samples` is null in a dry run. */
export function diagnoseDrag(
  collected: readonly { task: AblationTask; scaffold: TaskScaffold }[],
  samples: readonly Sample[] | null,
): DragReport {
  const full = stackWithout([]);
  const rows = COMPONENTS.flatMap((component) => {
    const without = stackWithout([component]);
    const harmed = samples && harmedTasks(samples, full.id, without.id);
    return SUITES.map((suite): DragRow => {
      const prompts = collected.filter(({ task }) => task.suite === suite).map(({ task, scaffold }) => ({
        gold: task.gold,
        id: task.id,
        // The whole prompt, because an answer in the source files does not need a tool to deliver it.
        withIt: buildPrompt(task, full, scaffold),
        withoutIt: buildPrompt(task, without, scaffold),
      }));
      const onlyHere = prompts.filter(({ gold, withIt, withoutIt }) => withIt.includes(gold) && !withoutIt.includes(gold));
      return {
        component,
        suite,
        addedTokens: prompts.reduce((sum, { withIt, withoutIt }) => sum + (withIt.length - withoutIt.length) / 4, 0) / prompts.length,
        onlySource: suite === "self-contained" ? null : onlyHere.length / prompts.length,
        harmedTasks: harmed && prompts.map(({ id }) => id).filter((id) => harmed.has(id)),
      };
    });
  });
  return {
    rows,
    suspects: COMPONENTS.filter((component) => {
      const own = rows.filter((row) => row.component === component);
      return own.some(({ addedTokens }) => addedTokens > 0) && own.every(({ onlySource }) => !onlySource);
    }),
  };
}
