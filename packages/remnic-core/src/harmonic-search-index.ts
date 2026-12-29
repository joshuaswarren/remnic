import type { AbstractionNode } from "./abstraction-nodes.js";
import type { CueAnchor } from "./cue-anchors.js";
import { normalizeRecallTokenSet } from "./recall-tokenization.js";
import { TimeSlice } from "./time-slice.js";

export interface HarmonicNodeTokens {
  title: ReadonlySet<string>;
  summary: ReadonlySet<string>;
  tags: ReadonlySet<string>;
  entities: ReadonlySet<string>;
  kind: ReadonlySet<string>;
}

export interface HarmonicAnchorTokens {
  value: ReadonlySet<string>;
  normalized: ReadonlySet<string>;
  type: ReadonlySet<string>;
  eligibleTags: ReadonlySet<string>;
}

/** Token → ascending positions of the nodes (or anchors) that carry it in any field. */
type Postings = ReadonlyMap<string, readonly number[]>;

export interface HarmonicSearchIndex {
  nodesById: ReadonlyMap<string, AbstractionNode>;
  /** By position in `graph.nodes`: node ids are only unique per record day (nodes/<day>/<nodeId>.json). */
  nodeTokens: readonly HarmonicNodeTokens[];
  /** By position in `graph.anchors`: anchor ids are only unique per anchorType. */
  anchorTokens: readonly HarmonicAnchorTokens[];
  nodePostings: Postings;
  anchorPostings: Postings;
  /** Source text → its tokens, so the next graph tokenizes only text that changed. */
  tokenSets: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface IndexableHarmonicGraph {
  nodes: readonly AbstractionNode[];
  anchors: readonly CueAnchor[];
}

/** Counters for tests and diagnostics. */
export const harmonicSearchIndexStats = { builds: 0, tokenized: 0 };

function addPostings(postings: Map<string, number[]>, position: number, fields: ReadonlySet<string>[]): void {
  for (const field of fields) {
    for (const token of field) {
      const positions = postings.get(token);
      if (positions === undefined) postings.set(token, [position]);
      // Positions arrive in ascending order, so a repeat from another field is always the last entry.
      else if (positions[positions.length - 1] !== position) positions.push(position);
    }
  }
}

async function buildHarmonicSearchIndex(
  graph: IndexableHarmonicGraph,
  known: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  abortSignal: AbortSignal | undefined,
): Promise<HarmonicSearchIndex> {
  harmonicSearchIndexStats.builds += 1;
  const slice = new TimeSlice(abortSignal);
  const tokenSets = new Map<string, ReadonlySet<string>>();
  const tokensOf = (text: string): ReadonlySet<string> => {
    let tokens = tokenSets.get(text);
    if (tokens !== undefined) return tokens;
    tokens = known?.get(text);
    if (tokens === undefined) {
      harmonicSearchIndexStats.tokenized += 1;
      tokens = normalizeRecallTokenSet(text);
    }
    tokenSets.set(text, tokens);
    return tokens;
  };

  const nodesById = new Map<string, AbstractionNode>();
  const nodeTokens: HarmonicNodeTokens[] = [];
  const nodePostings = new Map<string, number[]>();
  for (const [position, node] of graph.nodes.entries()) {
    if (slice.due()) await slice.pause();
    nodesById.set(node.nodeId, node);
    const tokens = {
      title: tokensOf(node.title ?? ""),
      summary: tokensOf(node.summary ?? ""),
      tags: tokensOf(node.tags?.join(" ") ?? ""),
      entities: tokensOf(node.entityRefs?.join(" ") ?? ""),
      kind: tokensOf(`${node.kind} ${node.abstractionLevel}`),
    };
    nodeTokens.push(tokens);
    addPostings(nodePostings, position, [tokens.title, tokens.summary, tokens.tags, tokens.entities, tokens.kind]);
  }

  const anchorTokens: HarmonicAnchorTokens[] = [];
  const anchorPostings = new Map<string, number[]>();
  for (const [position, anchor] of graph.anchors.entries()) {
    if (slice.due()) await slice.pause();
    const eligibleNodeTags = new Set(anchor.nodeRefs.flatMap((nodeRef) => nodesById.get(nodeRef)?.tags ?? []));
    const eligibleAnchorTags = anchor.tags?.filter((tag) => eligibleNodeTags.has(tag)) ?? [];
    const tokens = {
      value: tokensOf(anchor.anchorValue ?? ""),
      normalized: tokensOf(anchor.normalizedCue ?? ""),
      type: tokensOf(anchor.anchorType),
      eligibleTags: tokensOf(eligibleAnchorTags.join(" ")),
    };
    anchorTokens.push(tokens);
    addPostings(anchorPostings, position, [tokens.value, tokens.normalized, tokens.type, tokens.eligibleTags]);
  }
  return { nodesById, nodeTokens, anchorTokens, nodePostings, anchorPostings, tokenSets };
}

/** Both keyed on the graph object: a graph never changes once it is built, so neither does its index. */
const running = new WeakMap<IndexableHarmonicGraph, Promise<HarmonicSearchIndex>>();
const finished = new WeakMap<IndexableHarmonicGraph, HarmonicSearchIndex>();

/**
 * The scoring index of `graph`, built once and in short slices. `previous` is the
 * graph this one replaces: text that both share keeps its tokens. Pass `abortSignal`
 * only when nobody else can wait for this graph's index: it cancels the shared build.
 */
export function harmonicSearchIndex(
  graph: IndexableHarmonicGraph,
  previous?: IndexableHarmonicGraph,
  abortSignal?: AbortSignal,
): Promise<HarmonicSearchIndex> {
  const shared = running.get(graph);
  if (shared) return shared;
  const known = previous === undefined ? undefined : finished.get(previous)?.tokenSets;
  const building = buildHarmonicSearchIndex(graph, known, abortSignal).then((index) => {
    finished.set(graph, index);
    return index;
  });
  running.set(graph, building);
  // A failed build is not remembered: the next search on this graph tries again.
  building.catch(() => running.delete(graph));
  return building;
}

/** Ascending positions whose fields share at least one token with the query. All others score zero. */
export function matchingPositions(postings: Postings, queryTokens: ReadonlySet<string>): number[] {
  const matches = new Set<number>();
  for (const token of queryTokens) {
    for (const position of postings.get(token) ?? []) matches.add(position);
  }
  return [...matches].sort((left, right) => left - right);
}
