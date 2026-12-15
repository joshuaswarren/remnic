import { yieldToEventLoop } from "../recall-qos.js";
import type { MemoryProjectionCurrentState } from "../types.js";
import type { ProjectedEntityMentionRow } from "../memory-projection-store.js";

export async function buildEntityMentionRows(
  currentRows: MemoryProjectionCurrentState[],
): Promise<ProjectedEntityMentionRow[]> {
  // Chunk + yield so a large corpus never holds the event loop for the whole
  // flatMap in one turn (remnic check 133: converge rebuild starved recall).
  const mentions: ProjectedEntityMentionRow[] = [];
  const CHUNK = 1000;
  for (let i = 0; i < currentRows.length; i += CHUNK) {
    if (i > 0) await yieldToEventLoop();
    for (const row of currentRows.slice(i, i + CHUNK)) {
      if (row.entityRef) {
        mentions.push({
          memoryId: row.memoryId,
          entityRef: row.entityRef,
          mentionSource: "frontmatter.entityRef",
          created: row.created,
          updated: row.updated,
        });
      }
      for (const tag of row.tags ?? []) {
        if (!tag.includes(":")) continue;
        mentions.push({
          memoryId: row.memoryId,
          entityRef: tag,
          mentionSource: "tag",
          created: row.created,
          updated: row.updated,
        });
      }
    }
  }
  return mentions;
}
