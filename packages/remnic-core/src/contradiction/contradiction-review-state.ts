/**
 * The state of a review-queue entry: answered for good, deferred, or waiting
 * for the user. The queue writer and the scan read the same rules here.
 *
 * Split from contradiction-review.ts to keep that module inside the
 * source-size cap (issue #1995).
 */

import { isJudgeStandIn } from "./contradiction-judge.js";
import type { ContradictionPair, ResolutionVerb } from "./contradiction-review.js";

const TERMINAL_RESOLUTIONS = new Set<ResolutionVerb>([
  "keep-a",
  "keep-b",
  "merge",
  // Every preference-drift verb is terminal: the user has answered the "is
  // this preference still true?" question, so the item must leave the
  // unresolved queue and never be re-proposed by a later scan (issue #2371).
  "keep",
  "supersede",
  "archive",
]);

export function isTerminalResolution(resolution: ResolutionVerb | undefined): boolean {
  return resolution !== undefined && TERMINAL_RESOLUTIONS.has(resolution);
}

export function isDeferred(pair: Pick<ContradictionPair, "resolution" | "deferredUntil">): boolean {
  return pair.resolution === "needs-more-context" || Boolean(pair.deferredUntil);
}

/** A verdict a model reached that the user has not answered or deferred, and that is not a dormant "independent". */
function isAwaitingReview(pair: ContradictionPair): boolean {
  if (pair.resolution !== undefined || isDeferred(pair)) return false;
  return pair.verdict !== "independent" && !isJudgeStandIn(pair);
}

/**
 * Whether the new verdict replaces an open entry that has nothing to weigh
 * against it. A stand-in holds no verdict, so any verdict a model reached
 * replaces it. A waiting verdict stored without content hashes cannot show
 * which text it was reached on, so a verdict that can replaces it.
 *
 * A new stand-in replaces neither. It carries hashes like any entry a scan
 * writes, but no model reached it: taking the place of a waiting verdict, it
 * would show the user "LLM call failed" where the verdict had been.
 */
export function replacesUnfoundedEntry(
  existing: ContradictionPair,
  pair: Omit<ContradictionPair, "pairId">,
): boolean {
  if (existing.resolution !== undefined || isDeferred(existing)) return false;
  if (isJudgeStandIn(pair)) return false;
  if (isJudgeStandIn(existing)) return true;
  return isAwaitingReview(existing) && !existing.memoryContentHashes && Boolean(pair.memoryContentHashes);
}

/**
 * Whether a scan leaves the pair to the user instead of judging it again.
 *
 * It does when the user gave a final answer, whether or not a memory changed
 * since: `writePair` keeps that entry whatever a later verdict says, so a
 * new verdict would be thrown away. It also does when a verdict a model
 * reached waits for the user and the stored hashes show that both memories
 * read as they did when it was judged.
 *
 * A stand-in for a pair no model classified does not wait on the user, and
 * a waiting verdict stored without hashes cannot show what it covers. Both
 * are judged again, and `writePair` takes the new verdict.
 */
export function isLeftToUser(
  pair: ContradictionPair,
  getCurrentHash: (memoryId: string) => string | null,
): boolean {
  if (isTerminalResolution(pair.resolution)) return true;
  if (!isAwaitingReview(pair)) return false;
  return pair.memoryIds.every((memoryId) => {
    const judgedHash = pair.memoryContentHashes?.[memoryId];
    return judgedHash !== undefined && judgedHash === getCurrentHash(memoryId);
  });
}
