import { recallAtK } from "../../../scorer.js";
import type { TaskScaffold } from "./scaffold.js";
import type { AblationTask } from "./tasks.js";

/** Recall is asked for the largest of these, so a larger k could not be measured. */
export const RECALL_KS = [1, 2, 4] as const;

export interface RetrievalReport {
  /** Tasks with a stored memory that answers them. Only these are scored. */
  tasks: number;
  /** Share of those tasks whose memory is among the first k recalled. */
  recallAtK: { k: number; recall: number }[];
  /** Tasks whose memory was not recalled at all. */
  missed: string[];
}

/** Scores the order recall returned, by memory ID. Needs no model. */
export function scoreRetrieval(
  collected: readonly { task: AblationTask; scaffold: TaskScaffold }[],
): RetrievalReport {
  const scored = collected.flatMap(({ task, scaffold }) => {
    const { retrieval } = scaffold.memory_recall;
    return retrieval ? [{ taskId: task.id, ...retrieval }] : [];
  });
  return {
    tasks: scored.length,
    recallAtK: scored.length === 0 ? [] : RECALL_KS.map((k) => ({
      k,
      recall: scored.reduce((sum, { ids, wanted }) => sum + recallAtK(ids, [wanted], k), 0) / scored.length,
    })),
    missed: scored.filter(({ ids, wanted }) => !ids.includes(wanted)).map(({ taskId }) => taskId),
  };
}
