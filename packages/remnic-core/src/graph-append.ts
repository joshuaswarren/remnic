/**
 * Sibling of {@link "./graph.js"} holding the edge-append write path —
 * path helpers, the per-type-file batch append and its lock counters — so
 * graph.ts stays within its file-size ratchet cap (issue #1995), the same
 * split graph-write-lock.ts and graph-append-error.ts already use.
 * Type-only dependency on GraphEdge — no runtime cycle with graph.ts.
 */
import { appendFile, mkdir } from "node:fs/promises";
import * as path from "node:path";
import { emitGraphEvent } from "./graph-events.js";
import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import { assertGraphLockHeld, withGraphWriteLock } from "./graph-write-lock.js";
import type { GraphEdge, GraphType } from "./graph.js";

export function graphsDir(memoryDir: string): string {
  return path.join(memoryDir, "state", "graphs");
}

export function graphFilePath(memoryDir: string, type: GraphType): string {
  return path.join(graphsDir(memoryDir), `${type}.jsonl`);
}

export async function ensureGraphsDir(memoryDir: string): Promise<void> {
  await mkdir(graphsDir(memoryDir), { recursive: true });
}

/**
 * Write-lock acquisitions performed by appendEdge/appendEdges — the counter
 * tests and benches pin to show a batch pays one acquisition per graph type
 * instead of one per edge (same pattern as projectionRowUpdateStats).
 */
export const graphAppendStats = { lockAcquisitions: 0 };

export async function appendEdge(memoryDir: string, edge: GraphEdge): Promise<void> {
  await appendEdges(memoryDir, [edge]);
}

/**
 * Append a batch of edges, paying one write-lock acquisition and one append
 * per graph TYPE instead of one per edge. The entity-sibling fan in
 * onMemoryWritten took a full lock round-trip (exclusive lock create,
 * heartbeat timer, re-assert, open/write/close, unlink) per edge; an entity
 * with N siblings paid N serialized acquisitions on the same lock file.
 * Types flush in first-seen order — the same file order the sequential path
 * produced — and each edge's edge-added event emits after its file's write
 * lands, exactly as the per-edge path ordered them.
 */
export async function appendEdges(memoryDir: string, edges: readonly GraphEdge[]): Promise<void> {
  if (edges.length === 0) return;
  await ensureGraphsDir(memoryDir);
  const byType = new Map<GraphType, GraphEdge[]>();
  for (const edge of edges) {
    const group = byType.get(edge.type);
    if (group) group.push(edge);
    else byType.set(edge.type, [edge]);
  }
  for (const [type, group] of byType) {
    const filePath = graphFilePath(memoryDir, type);
    let body = "";
    for (const edge of group) body += `${JSON.stringify(edge)}\n`;
    await withGraphWriteLock(filePath, async (lock) => {
      graphAppendStats.lockAcquisitions += 1;
      // Round N+19 A: never append into a file a peer that broke this lock may rename over.
      await assertGraphLockHeld(filePath, lock);
      await appendFile(filePath, body, "utf8");
    });
    // Emit edge-added event for SSE subscribers (issue #691 PR 5/5).
    // Fail-open: emitGraphEvent catches listener errors so a bad SSE client
    // can never surface into the extraction pipeline.
    for (const edge of group) {
      emitGraphEvent(memoryDir, "edge-added", {
        source: edge.from,
        target: edge.to,
        kind: edge.type,
        weight: edge.weight,
        label: edge.label,
        confidence: readEdgeConfidence(edge),
      });
    }
  }
}
