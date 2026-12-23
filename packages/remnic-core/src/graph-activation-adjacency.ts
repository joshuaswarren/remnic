import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import type { GraphEdge } from "./graph.js";

interface AdjacencyState {
  adj: Map<string, GraphEdge[]>;
  /** Causal edges at the head of each node's list; undirected links follow them. */
  causalCounts: Map<string, number>;
  /** Edges of the list already folded into `adj`. */
  processed: number;
}

/**
 * One adjacency per edge list and floor. The edge cache only appends to a list
 * or replaces it, so a list's adjacency can be extended, and it is freed with
 * the list.
 */
const adjacencyByEdges = new WeakMap<readonly GraphEdge[], Map<number, AdjacencyState>>();

const strengthOf = (edge: GraphEdge): number => edge.weight * readEdgeConfidence(edge);

/** Add an undirected link, or let it replace a weaker row of the same link in place. */
function foldUndirected(adj: Map<string, GraphEdge[]>, edge: GraphEdge): void {
  const reversed = { ...edge, from: edge.to, to: edge.from };
  const fromList = adj.get(edge.from);
  const toList = adj.get(edge.to);
  const isSameLink = (kept: GraphEdge, oriented: GraphEdge): boolean =>
    kept.to === oriented.to && kept.type === oriented.type && kept.label === oriented.label;

  if (fromList && toList) {
    // Both ends hold the link, so search the shorter list: one end is often a hub.
    const [shorter, oriented] = fromList.length <= toList.length ? [fromList, edge] : [toList, reversed];
    const kept = shorter.find((candidate) => isSameLink(candidate, oriented));
    if (kept) {
      if (strengthOf(edge) <= strengthOf(kept)) return;
      for (const [list, replacement] of [[fromList, edge], [toList, reversed]] as const) {
        for (let i = 0; i < list.length; i += 1) {
          if (isSameLink(list[i], replacement)) list[i] = replacement;
        }
      }
      return;
    }
  }
  if (fromList) fromList.push(edge);
  else adj.set(edge.from, [edge]);
  // Look the far end up again: a self-link has just created its list.
  const farList = adj.get(edge.to);
  if (farList) farList.push(reversed);
  else adj.set(edge.to, [reversed]);
}

/**
 * Build the spreading-activation adjacency index: from → edges, directional for
 * causal edges, bidirectional for entity/time edges. Edges below the
 * confidence floor are pruned so BFS expansion cannot re-introduce them.
 *
 * Entity/time edges are undirected, and both endpoints' writes store the same
 * link (A→B, later B→A). Keep one per {pair, type, label}, the strongest, so
 * mirrored rows cannot double a neighbor's activation. Distinct links between
 * the same pair still add up.
 *
 * The result is kept for as long as `allEdges` is, and later calls fold in only
 * the edges appended since. Returns null when the deadline expires; the next
 * call resumes there, so a graph too large for one deadline still gets built.
 * Callers must treat the result as read-only and may only append to `allEdges`.
 */
export function buildActivationAdjacency(
  allEdges: readonly GraphEdge[],
  floor: number,
  deadlineExpired: () => boolean,
): Map<string, GraphEdge[]> | null {
  let byFloor = adjacencyByEdges.get(allEdges);
  if (!byFloor) {
    byFloor = new Map();
    adjacencyByEdges.set(allEdges, byFloor);
  }
  let state = byFloor.get(floor);
  if (!state) {
    state = { adj: new Map(), causalCounts: new Map(), processed: 0 };
    byFloor.set(floor, state);
  }
  const { adj, causalCounts } = state;
  for (let checked = 0; state.processed < allEdges.length; checked += 1) {
    if ((checked & 1023) === 0 && deadlineExpired()) return null;
    const edge = allEdges[state.processed];
    state.processed += 1;
    if (readEdgeConfidence(edge) < floor) continue;
    if (edge.type !== "causal") {
      foldUndirected(adj, edge);
      continue;
    }
    const causalCount = causalCounts.get(edge.from) ?? 0;
    const list = adj.get(edge.from);
    if (list) list.splice(causalCount, 0, edge);
    else adj.set(edge.from, [edge]);
    causalCounts.set(edge.from, causalCount + 1);
  }
  return deadlineExpired() ? null : adj;
}
