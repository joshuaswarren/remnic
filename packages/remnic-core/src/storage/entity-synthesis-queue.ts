import { yieldToEventLoop } from "../recall-qos.js";
import type { EntityFile } from "../types.js";
import {
  compareEntityTimestamps,
  isEntitySynthesisStale,
  latestEntityTimelineTimestamp,
} from "./entity-timeline.js";

/**
 * Entity files open at once. A wider read exceeds a low process fd limit
 * (issue #3821); the whole-store entity read uses the same width.
 */
const ENTITY_SYNTHESIS_QUEUE_READ_BATCH = 200;

/**
 * Names of the entities whose synthesis is out of date, newest evidence first.
 *
 * Runs before every synthesis pass, over every entity. It reads a bounded
 * batch at a time, hands the event loop back between batches, keeps only the
 * stale names rather than every parsed entity, and works out each entity's
 * newest timeline entry once instead of on every comparison of the sort.
 */
export async function listStaleEntitySynthesisNames(
  entityNames: readonly string[],
  readEntityFile: (entityName: string) => Promise<EntityFile | null>,
): Promise<string[]> {
  const stale: Array<{ entityName: string; latestTimestamp: string }> = [];

  for (let start = 0; start < entityNames.length; start += ENTITY_SYNTHESIS_QUEUE_READ_BATCH) {
    if (start > 0) await yieldToEventLoop();
    const batch = entityNames.slice(start, start + ENTITY_SYNTHESIS_QUEUE_READ_BATCH);
    const entities = await Promise.all(batch.map((entityName) => readEntityFile(entityName)));
    for (const [offset, entity] of entities.entries()) {
      if (!entity || !isEntitySynthesisStale(entity)) continue;
      stale.push({
        entityName: batch[offset],
        latestTimestamp: latestEntityTimelineTimestamp(entity) ?? "",
      });
    }
  }

  return stale
    .sort((left, right) => compareEntityTimestamps(right.latestTimestamp, left.latestTimestamp))
    .map(({ entityName }) => entityName);
}

/** The queue is derived. A damaged ordering hint never replaces or hides source evidence. */
export function parseEntitySynthesisQueue(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "entityNames" in parsed && Array.isArray(parsed.entityNames)) {
      return parsed.entityNames.filter((name): name is string => typeof name === "string");
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return [];
}
