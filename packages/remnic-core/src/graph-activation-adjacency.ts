import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import type { GraphEdge } from "./graph.js";

/** A node's undirected links. `peerAt[i]` is where the other half of `rows[i]` sits in the far node's rows. */
interface LinkList {
  rows: GraphEdge[];
  peerAt: number[];
}

interface AdjacencyState {
  adj: Map<string, GraphEdge[]>;
  /** Edges of the list already folded into the maps below. */
  processed: number;
  causal: Map<string, GraphEdge[]>;
  undirected: Map<string, LinkList>;
  /** Nodes whose list in `adj` is missing folded edges. */
  stale: Set<string>;
}

/**
 * One adjacency per edge list and floor. The edge cache only appends to a list
 * or replaces it, so a list's adjacency can be extended, and it is freed with
 * the list.
 */
const adjacencyByEdges = new WeakMap<readonly GraphEdge[], Map<number, AdjacencyState>>();

const strengthOf = (edge: GraphEdge): number => edge.weight * readEdgeConfidence(edge);

function linksOf(undirected: Map<string, LinkList>, node: string): LinkList {
  let links = undirected.get(node);
  if (!links) {
    links = { rows: [], peerAt: [] };
    undirected.set(node, links);
  }
  return links;
}

/** Add an undirected link, or let a stronger row of a known link take its place at both ends. */
function foldUndirected({ undirected, stale }: AdjacencyState, edge: GraphEdge): void {
  const reversed = { ...edge, from: edge.to, to: edge.from };
  const near = linksOf(undirected, edge.from);
  const far = linksOf(undirected, edge.to);
  // Both ends hold the link, so search the shorter list: one end is often a hub.
  const [searched, row, other, otherRow] =
    near.rows.length <= far.rows.length ? [near, edge, far, reversed] : [far, reversed, near, edge];
  const at = searched.rows.findIndex(
    (kept) => kept.to === row.to && kept.type === row.type && kept.label === row.label,
  );
  if (at === -1) {
    const nearAt = near.rows.push(edge) - 1;
    const farAt = far.rows.push(reversed) - 1;
    near.peerAt[nearAt] = farAt;
    far.peerAt[farAt] = nearAt;
  } else if (strengthOf(row) > strengthOf(searched.rows[at])) {
    searched.rows[at] = row;
    other.rows[searched.peerAt[at]] = otherRow;
  } else {
    return;
  }
  stale.add(edge.from).add(edge.to);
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
    state = { adj: new Map(), processed: 0, causal: new Map(), undirected: new Map(), stale: new Set() };
    byFloor.set(floor, state);
  }
  const { adj, causal, undirected, stale } = state;
  for (let checked = 0; state.processed < allEdges.length; checked += 1) {
    if ((checked & 1023) === 0 && deadlineExpired()) return null;
    const edge = allEdges[state.processed];
    state.processed += 1;
    if (readEdgeConfidence(edge) < floor) continue;
    if (edge.type !== "causal") {
      foldUndirected(state, edge);
      continue;
    }
    const list = causal.get(edge.from);
    if (list) list.push(edge);
    else causal.set(edge.from, [edge]);
    stale.add(edge.from);
  }
  let listed = 0;
  for (const node of stale) {
    if ((listed & 1023) === 0 && deadlineExpired()) return null;
    listed += 1;
    const causalEdges = causal.get(node);
    const links = undirected.get(node)?.rows ?? [];
    // Causal edges come first. A node without any shares its link list instead of copying it.
    adj.set(node, causalEdges ? [...causalEdges, ...links] : links);
    stale.delete(node);
  }
  return adj;
}
