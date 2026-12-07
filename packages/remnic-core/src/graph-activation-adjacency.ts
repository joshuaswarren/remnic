import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import type { GraphEdge } from "./graph.js";

/**
 * Build the spreading-activation adjacency index: from → edges, directional for
 * causal edges, bidirectional for entity/time edges. Edges below the
 * confidence floor are pruned so BFS expansion cannot re-introduce them.
 *
 * Entity/time edges are undirected, and both endpoints' writes store the same
 * link (A→B, later B→A). Keep one per {pair, type, label}, the strongest, so
 * mirrored rows cannot double a neighbor's activation. Distinct links between
 * the same pair still add up. Returns null when the deadline expires.
 */
export function buildActivationAdjacency(
  allEdges: readonly GraphEdge[],
  floor: number,
  deadlineExpired: () => boolean,
): Map<string, GraphEdge[]> | null {
  const adj = new Map<string, GraphEdge[]>();
  const addAdj = (node: string, edge: GraphEdge) => {
    const list = adj.get(node);
    if (list) list.push(edge);
    else adj.set(node, [edge]);
  };
  const undirected = new Map<string, { edge: GraphEdge; strength: number }>();
  for (let i = 0; i < allEdges.length; i += 1) {
    if ((i & 1023) === 0 && deadlineExpired()) return null;
    const edge = allEdges[i];
    const conf = readEdgeConfidence(edge);
    if (conf < floor) continue;
    if (edge.type === "causal") {
      addAdj(edge.from, edge);
      continue;
    }
    const [lo, hi] = edge.from < edge.to ? [edge.from, edge.to] : [edge.to, edge.from];
    const key = `${edge.type}\0${edge.label}\0${lo}\0${hi}`;
    const strength = edge.weight * conf;
    const kept = undirected.get(key);
    if (!kept || strength > kept.strength) undirected.set(key, { edge, strength });
  }
  let built = 0;
  for (const { edge } of undirected.values()) {
    if ((built & 1023) === 0 && deadlineExpired()) return null;
    built += 1;
    addAdj(edge.from, edge);
    addAdj(edge.to, { ...edge, from: edge.to, to: edge.from });
  }
  return adj;
}
