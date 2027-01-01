import { z } from "zod";
import { yieldToEventLoop } from "../recall-qos.js";
import { readHeader, verifyKey } from "../secure-store/header.js";
import { SecureStoreDecryptError, SecureStoreTruncatedEnvelopeError } from "../secure-store/secure-fs.js";
import type { StorageManager } from "../storage.js";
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

const queueSchema = z.object({ entityNames: z.array(z.string().catch("")) });

/** Rebuild only this derived file, and only with a verified encryption key. */
export async function readSynthesisOrder(storage: StorageManager, secureStoreMemoryRoot: string): Promise<string[]> {
  try {
    return await storage.readEntitySynthesisQueue();
  } catch (error) {
    if (!(error instanceof SecureStoreDecryptError || error instanceof SecureStoreTruncatedEnvelopeError)) throw error;
    const header = await readHeader(secureStoreMemoryRoot);
    const key = storage.resolveWriteKey();
    if (!header || !key || !verifyKey(header, key)) throw error;
    return [];
  }
}

/** A damaged ordering hint never replaces or hides source evidence. */
export function parseEntitySynthesisQueue(raw: string): string[] {
  try {
    return queueSchema.safeParse(JSON.parse(raw)).data?.entityNames.filter(Boolean) ?? [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}
