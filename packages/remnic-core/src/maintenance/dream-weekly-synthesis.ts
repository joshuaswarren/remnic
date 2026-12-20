/**
 * Weekly dream synthesis helpers (issue #15144): cross-domain missing-link
 * detection from graph neighborhoods (>=2 shared neighbors, no direct edge).
 */

import path from "node:path";
import { mkdir } from "node:fs/promises";

import { isoWeekId } from "../compounding/iso-week.js";
import { readAllEdges, type GraphEdge } from "../graph.js";
import type { GraphConstructionCapabilitySet } from "../capabilities.js";
import { writeFileAtomically } from "./atomic-file.js";

export type DreamGraphNode = {
  id: string;
  /** Cross-domain bucket — namespace slug, category, or `default`. */
  domain: string;
};

export type DreamGraphUndirectedEdge = {
  a: string;
  b: string;
};

export type CrossDomainMissingLink = {
  nodeA: string;
  nodeB: string;
  domainA: string;
  domainB: string;
  sharedNeighbors: string[];
};

const DEFAULT_MIN_SHARED_NEIGHBORS = 2;

const DEFAULT_DREAM_GRAPH_CAPS: Pick<
  GraphConstructionCapabilitySet,
  "entityGraph" | "timeGraph" | "causalGraph"
> = {
  entityGraph: true,
  timeGraph: true,
  causalGraph: true,
};

function buildAdjacency(edges: readonly DreamGraphUndirectedEdge[]): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  const touch = (id: string) => {
    let set = adj.get(id);
    if (!set) {
      set = new Set();
      adj.set(id, set);
    }
    return set;
  };
  for (const { a, b } of edges) {
    if (a === b) continue;
    touch(a).add(b);
    touch(b).add(a);
  }
  return adj;
}

function hasDirectEdge(adj: Map<string, Set<string>>, a: string, b: string): boolean {
  return adj.get(a)?.has(b) ?? false;
}

/**
 * Pure detector: cross-domain node pairs with no direct link but at least
 * `minSharedNeighbors` common neighbors.
 */
export function detectCrossDomainMissingLinks(
  nodes: readonly DreamGraphNode[],
  edges: readonly DreamGraphUndirectedEdge[],
  minSharedNeighbors = DEFAULT_MIN_SHARED_NEIGHBORS,
): CrossDomainMissingLink[] {
  if (minSharedNeighbors < 1 || nodes.length < 2) return [];

  const domainById = new Map(nodes.map((n) => [n.id, n.domain] as const));
  const adj = buildAdjacency(edges);
  const ids = [...domainById.keys()].sort();
  const out: CrossDomainMissingLink[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    const idA = ids[i]!;
    const domainA = domainById.get(idA);
    if (!domainA) continue;
    const neighA = adj.get(idA) ?? new Set<string>();
    for (let j = i + 1; j < ids.length; j += 1) {
      const idB = ids[j]!;
      const domainB = domainById.get(idB);
      if (!domainB || domainA === domainB) continue;
      if (hasDirectEdge(adj, idA, idB)) continue;
      const neighB = adj.get(idB) ?? new Set<string>();
      const shared: string[] = [];
      for (const n of neighA) {
        if (neighB.has(n)) shared.push(n);
      }
      if (shared.length < minSharedNeighbors) continue;
      shared.sort();
      out.push({
        nodeA: idA,
        nodeB: idB,
        domainA,
        domainB,
        sharedNeighbors: shared,
      });
    }
  }

  return out;
}

function namespaceSlugFromPath(normalized: string): string | undefined {
  const fromRoot = normalized.startsWith("namespaces/") ? normalized : undefined;
  const fromSegment = fromRoot ?? (() => {
    const marker = "/namespaces/";
    const idx = normalized.indexOf(marker);
    return idx === -1 ? undefined : normalized.slice(idx + 1);
  })();
  if (!fromSegment?.startsWith("namespaces/")) return undefined;
  const after = fromSegment.slice("namespaces/".length);
  const slash = after.indexOf("/");
  const slug = slash === -1 ? after : after.slice(0, slash);
  return slug.length > 0 ? slug : undefined;
}

export function memoryPathDomain(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const ns = namespaceSlugFromPath(normalized);
  if (ns) return ns;
  const segments = normalized.split("/").filter(Boolean);
  return segments[0] ?? "default";
}

function graphEdgesToUndirected(edges: readonly GraphEdge[]): DreamGraphUndirectedEdge[] {
  const out: DreamGraphUndirectedEdge[] = [];
  for (const e of edges) {
    const a = e.from;
    const b = e.to;
    if (!a || !b) continue;
    out.push({ a, b });
  }
  return out;
}

function collectNodeIds(edges: readonly DreamGraphUndirectedEdge[]): DreamGraphNode[] {
  const ids = new Set<string>();
  for (const { a, b } of edges) {
    ids.add(a);
    ids.add(b);
  }
  return [...ids]
    .sort()
    .map((id) => ({ id, domain: memoryPathDomain(id) }));
}

export type WeeklyDreamSynthesisArtifact = {
  schemaVersion: 1;
  weekId: string;
  generatedAt: string;
  missingLinks: CrossDomainMissingLink[];
};

export function weeklyDreamSynthesisReportPath(memoryDir: string, weekId: string): string {
  return path.join(memoryDir, "state", "dream-weekly-synthesis", `${weekId}.json`);
}

/**
 * Run the weekly missing-link pass and persist JSON under state/. Best-effort;
 * returns an empty list when the graph has no edges.
 */
export async function runWeeklyDreamMissingLinkSynthesis(
  memoryDir: string,
  options: {
    weekId?: string;
    minSharedNeighbors?: number;
    graphCaps?: Pick<GraphConstructionCapabilitySet, "entityGraph" | "timeGraph" | "causalGraph">;
  } = {},
): Promise<{ weekId: string; missingLinks: CrossDomainMissingLink[]; reportPath: string | null }> {
  const weekId = options.weekId ?? isoWeekId(new Date());
  const edgesRaw = await readAllEdges(memoryDir, options.graphCaps ?? DEFAULT_DREAM_GRAPH_CAPS);
  const undirected = graphEdgesToUndirected(edgesRaw);
  const nodes = collectNodeIds(undirected);
  const missingLinks = detectCrossDomainMissingLinks(
    nodes,
    undirected,
    options.minSharedNeighbors ?? DEFAULT_MIN_SHARED_NEIGHBORS,
  );

  if (undirected.length === 0) {
    return { weekId, missingLinks, reportPath: null };
  }

  const artifact: WeeklyDreamSynthesisArtifact = {
    schemaVersion: 1,
    weekId,
    generatedAt: new Date().toISOString(),
    missingLinks,
  };
  const reportPath = weeklyDreamSynthesisReportPath(memoryDir, weekId);
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFileAtomically(reportPath, `${JSON.stringify(artifact, null, 2)}\n`);
  return { weekId, missingLinks, reportPath };
}