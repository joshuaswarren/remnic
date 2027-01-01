import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import type { GraphEdge } from "./graph.js";

/** A node's undirected links. `peerAt[i]` is where the other half of `rows[i]` sits in the far node's rows. */
interface LinkList {
  rows: GraphEdge[];
  peerAt: number[];
  index?: { nextRow: number; byLabel: Map<string, Map<string, number>> };
}

interface AdjacencyState {
  adj: Map<string, GraphEdge[]>;
  /** Edges of the list already folded into the maps below. */
  processed: number;
  causal: Map<string, GraphEdge[]>;
  undirected: Map<string, LinkList>;
  /** Nodes whose list in `adj` is missing folded edges. */
  stale: Set<string>;
  /** Lazily built dense integer-indexed view kept in sync with `adj`. */
  indexed?: IndexedActivationAdjacencyState;
}

/**
 * Reusable generation-stamped scratchpad for synchronous `spreadingActivation`
 * traversals. Avoids O(|V|) per-query allocations when a query only touches a
 * small candidate subgraph of a 100k+ node graph.
 */
export interface ActivationScratchpad {
  generation: number;
  frontierGeneration: number;
  seedGen: Int32Array;
  candGen: Int32Array;
  candSlot: Int32Array;
  reachedMaskGen: Int32Array;
  reachedMask: Int32Array;
  frontierGen: Int32Array;
  frontierSlot: Int32Array;
}

/**
 * Dense integer-indexed projection of an activation adjacency map.
 * Each visited node string maps to an integer id `0..idToNode.length-1`, and
 * its incident edges live in four shared flat typed-array buffers spanned by
 * `[nodeEdgeStart[id], nodeEdgeEnd[id])`. Materialization is lazy per visited
 * node so large graphs pay zero upfront indexing cost for unvisited regions.
 */
export interface IndexedActivationAdjacency {
  readonly adj: Map<string, GraphEdge[]>;
  readonly nodeToId: Map<string, number>;
  readonly idToNode: string[];
  nodeEdgeStart: Int32Array;
  nodeEdgeEnd: Int32Array;
  edgeTargets: Int32Array;
  edgeWeights: Float64Array;
  edgeConfs: Float64Array;
  edgeTypes: Uint8Array;
  edgeLen: number;
  deadEdges: number;
  readonly scratch: ActivationScratchpad;
}

interface IndexedActivationAdjacencyState extends IndexedActivationAdjacency {
  staleNodes: Set<string>;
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

const linkLabel = (edge: GraphEdge): string => `${edge.type}:${edge.label}`;

function linkPosition(links: LinkList, row: GraphEdge): number {
  const { rows } = links;
  if (rows.length < 32) {
    return rows.findIndex(
      (kept) => kept.to === row.to && kept.type === row.type && kept.label === row.label,
    );
  }

  // Only index a hub when the other end is also dense. Replacements never change a link's key.
  links.index ??= { nextRow: 0, byLabel: new Map() };
  const { index } = links;
  for (; index.nextRow < rows.length; index.nextRow += 1) {
    const kept = rows[index.nextRow]!;
    const key = linkLabel(kept);
    let targets = index.byLabel.get(key);
    if (!targets) {
      targets = new Map();
      index.byLabel.set(key, targets);
    }
    if (!targets.has(kept.to)) targets.set(kept.to, index.nextRow);
  }
  return index.byLabel.get(linkLabel(row))?.get(row.to) ?? -1;
}

/** Add an undirected link, or let a stronger row of a known link take its place at both ends. */
function foldUndirected({ undirected, stale }: AdjacencyState, edge: GraphEdge): void {
  const reversed = { ...edge, from: edge.to, to: edge.from };
  const near = linksOf(undirected, edge.from);
  const far = linksOf(undirected, edge.to);
  // Both ends hold the link, so search the shorter list: one end is often a hub.
  const [searched, row, other, otherRow] =
    near.rows.length <= far.rows.length ? [near, edge, far, reversed] : [far, reversed, near, edge];
  const at = linkPosition(searched, row);
  if (at === -1) {
    const nearAt = near.rows.push(edge) - 1;
    const farAt = far.rows.push(reversed) - 1;
    near.peerAt[nearAt] = farAt;
    far.peerAt[farAt] = nearAt;
  } else if (strengthOf(row) > strengthOf(searched.rows[at]!)) {
    searched.rows[at] = row;
    other.rows[searched.peerAt[at]!] = otherRow;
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
    const edge = allEdges[state.processed]!;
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
    if (state.indexed) state.indexed.staleNodes.add(node);
    stale.delete(node);
  }
  return adj;
}

function createActivationScratchpad(capacity: number): ActivationScratchpad {
  const cap = Math.max(64, capacity);
  return {
    generation: 0,
    frontierGeneration: 0,
    seedGen: new Int32Array(cap),
    candGen: new Int32Array(cap),
    candSlot: new Int32Array(cap),
    reachedMaskGen: new Int32Array(cap),
    reachedMask: new Int32Array(cap),
    frontierGen: new Int32Array(cap),
    frontierSlot: new Int32Array(cap),
  };
}

function ensureScratchpadCapacity(scratch: ActivationScratchpad, needed: number): void {
  if (needed <= scratch.seedGen.length) return;
  let cap = scratch.seedGen.length;
  while (cap < needed) cap *= 2;
  const grow = (prev: Int32Array): Int32Array => {
    const next = new Int32Array(cap);
    next.set(prev);
    return next;
  };
  scratch.seedGen = grow(scratch.seedGen);
  scratch.candGen = grow(scratch.candGen);
  scratch.candSlot = grow(scratch.candSlot);
  scratch.reachedMaskGen = grow(scratch.reachedMaskGen);
  scratch.reachedMask = grow(scratch.reachedMask);
  scratch.frontierGen = grow(scratch.frontierGen);
  scratch.frontierSlot = grow(scratch.frontierSlot);
}

function ensureNodeCapacity(indexed: IndexedActivationAdjacency, needed: number): void {
  if (needed <= indexed.nodeEdgeStart.length) return;
  let cap = indexed.nodeEdgeStart.length;
  while (cap < needed) cap *= 2;
  const nextStart = new Int32Array(cap);
  nextStart.fill(-1);
  nextStart.set(indexed.nodeEdgeStart);
  indexed.nodeEdgeStart = nextStart;
  const nextEnd = new Int32Array(cap);
  nextEnd.set(indexed.nodeEdgeEnd);
  indexed.nodeEdgeEnd = nextEnd;
  ensureScratchpadCapacity(indexed.scratch, cap);
}

function ensureEdgeBufferCapacity(indexed: IndexedActivationAdjacency, needed: number): void {
  if (needed <= indexed.edgeTargets.length) return;
  let cap = indexed.edgeTargets.length;
  while (cap < needed) cap *= 2;
  const nextTargets = new Int32Array(cap);
  nextTargets.set(indexed.edgeTargets.subarray(0, indexed.edgeLen));
  indexed.edgeTargets = nextTargets;
  const nextWeights = new Float64Array(cap);
  nextWeights.set(indexed.edgeWeights.subarray(0, indexed.edgeLen));
  indexed.edgeWeights = nextWeights;
  const nextConfs = new Float64Array(cap);
  nextConfs.set(indexed.edgeConfs.subarray(0, indexed.edgeLen));
  indexed.edgeConfs = nextConfs;
  const nextTypes = new Uint8Array(cap);
  nextTypes.set(indexed.edgeTypes.subarray(0, indexed.edgeLen));
  indexed.edgeTypes = nextTypes;
}

/** Intern a node string into `indexed` and grow per-node/scratch arrays if needed. */
export function internIndexedNode(indexed: IndexedActivationAdjacency, node: string): number {
  const existing = indexed.nodeToId.get(node);
  if (existing !== undefined) return existing;
  const id = indexed.idToNode.length;
  ensureNodeCapacity(indexed, id + 1);
  indexed.idToNode.push(node);
  indexed.nodeToId.set(node, id);
  indexed.nodeEdgeStart[id] = -1;
  indexed.nodeEdgeEnd[id] = 0;
  return id;
}

export const ACTIVATION_EDGE_BLOCK_SIZE = 1_024;

/**
 * Fill consecutive blocks at the unpublished tail of the flat buffers. BFS can
 * score each block immediately, but only a complete slice is visible to later
 * traversals. On timeout the next materialization can reuse the same tail.
 */
export function materializeIndexedEdgeBlock(
  indexed: IndexedActivationAdjacency,
  nodeId: number,
  edges: readonly GraphEdge[],
  offset: number,
): void {
  const node = indexed.idToNode[nodeId]!;
  const start = indexed.edgeLen;
  const end = Math.min(offset + ACTIVATION_EDGE_BLOCK_SIZE, edges.length);
  // Reserve once: buffer growth copies only the published prefix.
  if (offset === 0) ensureEdgeBufferCapacity(indexed, start + edges.length);
  const targets = indexed.edgeTargets;
  const weights = indexed.edgeWeights;
  const confs = indexed.edgeConfs;
  const types = indexed.edgeTypes;
  for (let i = offset; i < end; i += 1) {
    const edge = edges[i]!;
    const neighbor = edge.to === node ? edge.from : edge.to;
    const pos = start + i;
    targets[pos] = internIndexedNode(indexed, neighbor);
    weights[pos] = edge.weight;
    confs[pos] = readEdgeConfidence(edge);
    types[pos] = edge.type === "entity" ? 0 : edge.type === "time" ? 1 : 2;
  }
  if (end === edges.length) {
    indexed.nodeEdgeStart[nodeId] = start;
    indexed.nodeEdgeEnd[nodeId] = start + end;
    indexed.edgeLen = start + end;
  }
}

/** PageRank needs the whole slice before it can normalize a node's outflow. */
export function materializeIndexedNode(
  indexed: IndexedActivationAdjacency,
  nodeId: number,
  deadlineExpired?: () => boolean,
): boolean {
  const edges = indexed.adj.get(indexed.idToNode[nodeId]!) ?? [];
  materializeIndexedEdgeBlock(indexed, nodeId, edges, 0);
  for (let offset = ACTIVATION_EDGE_BLOCK_SIZE; offset < edges.length; offset += ACTIVATION_EDGE_BLOCK_SIZE) {
    if (deadlineExpired?.()) return false;
    materializeIndexedEdgeBlock(indexed, nodeId, edges, offset);
  }
  return true;
}

/**
 * Build or incrementally invalidate the lazy flat-buffer activation adjacency
 * backed by the same WeakMap cache as {@link buildActivationAdjacency}.
 */
export function buildIndexedActivationAdjacency(
  allEdges: readonly GraphEdge[],
  floor: number,
  deadlineExpired: () => boolean,
): IndexedActivationAdjacency | null {
  const adj = buildActivationAdjacency(allEdges, floor, deadlineExpired);
  if (!adj) return null;

  const state = adjacencyByEdges.get(allEdges)?.get(floor);
  if (!state) return null;

  let indexed = state.indexed;
  if (!indexed) {
    const initNodeCap = 256;
    const initEdgeCap = 1024;
    const nodeEdgeStart = new Int32Array(initNodeCap);
    nodeEdgeStart.fill(-1);
    indexed = {
      adj,
      nodeToId: new Map<string, number>(),
      idToNode: [],
      nodeEdgeStart,
      nodeEdgeEnd: new Int32Array(initNodeCap),
      edgeTargets: new Int32Array(initEdgeCap),
      edgeWeights: new Float64Array(initEdgeCap),
      edgeConfs: new Float64Array(initEdgeCap),
      edgeTypes: new Uint8Array(initEdgeCap),
      edgeLen: 0,
      deadEdges: 0,
      scratch: createActivationScratchpad(initNodeCap),
      staleNodes: new Set<string>(),
    };
    state.indexed = indexed;
    return indexed;
  }

  if (indexed.staleNodes.size > 0) {
    for (const node of indexed.staleNodes) {
      const nodeId = indexed.nodeToId.get(node);
      if (nodeId !== undefined) {
        const prevStart = indexed.nodeEdgeStart[nodeId]!;
        if (prevStart >= 0) {
          indexed.deadEdges += indexed.nodeEdgeEnd[nodeId]! - prevStart;
          indexed.nodeEdgeStart[nodeId] = -1;
          indexed.nodeEdgeEnd[nodeId] = 0;
        }
      }
    }
    indexed.staleNodes.clear();
    // Reclaim stale edge slices if repeated incremental writes leave >50% dead space.
    if (indexed.deadEdges > 16_384 && indexed.deadEdges * 2 > indexed.edgeLen) {
      indexed.nodeEdgeStart.fill(-1, 0, indexed.idToNode.length);
      indexed.nodeEdgeEnd.fill(0, 0, indexed.idToNode.length);
      indexed.edgeLen = 0;
      indexed.deadEdges = 0;
    }
  }

  return indexed;
}
