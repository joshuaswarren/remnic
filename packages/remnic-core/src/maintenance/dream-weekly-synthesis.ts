/**
 * Weekly dream synthesis helpers (issue #15144): cross-domain missing-link
 * detection from graph neighborhoods (>=2 shared neighbors, no direct edge).
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { mkdir, readFile } from "node:fs/promises";

import { isoWeekId } from "../compounding/iso-week.js";
import { readEdgesStrict, type GraphEdge } from "../graph.js";
import type { GraphConstructionCapabilitySet } from "../capabilities.js";
import { writeFileAtomically } from "./atomic-file.js";
import { isRecord } from "../store-contract.js";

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
/** Cap neighbor–neighbor enumeration per hub (high-degree safety). */
export const DEFAULT_MAX_NEIGHBORS_PER_HUB_FOR_PAIRING = 256;
/** Cap emitted missing-link rows per weekly run. */
export const DEFAULT_MAX_OUTPUT_MISSING_LINKS = 5_000;

export type DetectCrossDomainMissingLinksOptions = {
  maxOutputLinks?: number;
  maxNeighborsPerHubForPairing?: number;
};

function canonicalUndirectedPairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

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

/** Bound hub fan-out without starving later domains (sorted ids cluster by path). */
function cappedHubNeighbors(
  neighbors: readonly string[],
  domainById: Map<string, string>,
  maxPerHub: number,
): string[] {
  if (neighbors.length <= maxPerHub) return [...neighbors].sort();
  const byDomain = new Map<string, string[]>();
  for (const id of neighbors) {
    const domain = domainById.get(id) ?? "?";
    const bucket = byDomain.get(domain) ?? [];
    bucket.push(id);
    byDomain.set(domain, bucket);
  }
  for (const bucket of byDomain.values()) bucket.sort();
  const out: string[] = [];
  const domains = [...byDomain.keys()].sort();
  const perDomain = Math.max(2, Math.floor(maxPerHub / Math.max(1, domains.length)));
  for (const domain of domains) {
    out.push(...(byDomain.get(domain) ?? []).slice(0, perDomain));
  }
  return out.sort().slice(0, maxPerHub);
}

/**
 * Pure detector: cross-domain node pairs with no direct link but at least
 * `minSharedNeighbors` common neighbors.
 */
export function detectCrossDomainMissingLinks(
  nodes: readonly DreamGraphNode[],
  edges: readonly DreamGraphUndirectedEdge[],
  minSharedNeighbors = DEFAULT_MIN_SHARED_NEIGHBORS,
  options: DetectCrossDomainMissingLinksOptions = {},
): CrossDomainMissingLink[] {
  if (minSharedNeighbors < 1 || nodes.length < 2) return [];

  const maxOutputLinks = options.maxOutputLinks ?? DEFAULT_MAX_OUTPUT_MISSING_LINKS;
  const maxNeighborsPerHub =
    options.maxNeighborsPerHubForPairing ?? DEFAULT_MAX_NEIGHBORS_PER_HUB_FOR_PAIRING;
  if (maxOutputLinks <= 0 || maxNeighborsPerHub < 2) return [];

  const domainById = new Map(nodes.map((n) => [n.id, n.domain] as const));
  const adj = buildAdjacency(edges);
  const sharedByPair = new Map<string, Set<string>>();

  const hubIds = [...adj.keys()].sort();
  for (const hub of hubIds) {
    const capped = cappedHubNeighbors([...(adj.get(hub) ?? [])], domainById, maxNeighborsPerHub);
    const byDomain = new Map<string, string[]>();
    for (const id of capped) {
      const domain = domainById.get(id);
      if (!domain) continue;
      const bucket = byDomain.get(domain) ?? [];
      bucket.push(id);
      byDomain.set(domain, bucket);
    }
    const domains = [...byDomain.keys()].sort();
    for (let di = 0; di < domains.length; di += 1) {
      const domainU = domains[di]!;
      const listU = byDomain.get(domainU) ?? [];
      for (let dj = di + 1; dj < domains.length; dj += 1) {
        const domainV = domains[dj]!;
        const listV = byDomain.get(domainV) ?? [];
        for (const u of listU) {
          for (const v of listV) {
            if (hasDirectEdge(adj, u, v)) continue;
            const key = canonicalUndirectedPairKey(u, v);
            let shared = sharedByPair.get(key);
            if (!shared) {
              shared = new Set();
              sharedByPair.set(key, shared);
            }
            shared.add(hub);
          }
        }
      }
    }
  }

  const out: CrossDomainMissingLink[] = [];
  for (const [key, sharedSet] of sharedByPair) {
    if (sharedSet.size < minSharedNeighbors) continue;
    // SAFETY: keys are built by canonicalUndirectedPairKey as `${a}\0${b}` with
    // node ids that never contain NUL, so the split always yields exactly two ids.
    const [nodeA, nodeB] = key.split("\0") as [string, string];
    const domainA = domainById.get(nodeA);
    const domainB = domainById.get(nodeB);
    if (!domainA || !domainB) continue;
    const sharedNeighbors = [...sharedSet].sort();
    out.push({ nodeA, nodeB, domainA, domainB, sharedNeighbors });
  }

  if (out.length > maxOutputLinks) {
    out.sort(
      (a, b) =>
        b.sharedNeighbors.length - a.sharedNeighbors.length ||
        a.nodeA.localeCompare(b.nodeA) ||
        a.nodeB.localeCompare(b.nodeB),
    );
    return out.slice(0, maxOutputLinks);
  }
  out.sort(
    (a, b) =>
      a.nodeA.localeCompare(b.nodeA) ||
      a.nodeB.localeCompare(b.nodeB) ||
      b.sharedNeighbors.length - a.sharedNeighbors.length,
  );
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
  /** Stable hash of undirected edge keys — idempotent re-runs in the same week. */
  graphFingerprint: string;
  missingLinks: CrossDomainMissingLink[];
};

export function fingerprintUndirectedEdges(edges: readonly DreamGraphUndirectedEdge[]): string {
  const keys = edges
    .map(({ a, b }) => canonicalUndirectedPairKey(a, b))
    .filter((k) => k.length > 0)
    .sort();
  return createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 32);
}

const WEEK_ID_RE = /^\d{4}-W\d{2}$/;

async function readWeeklyDreamArtifact(
  reportPath: string,
): Promise<WeeklyDreamSynthesisArtifact | null> {
  try {
    const raw = await readFile(reportPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    // `String(v) === v` holds only for string primitives; combined with the
    // strict `YYYY-Www` shape this proves weekId is a real string — no typeof.
    const weekIdText = String(parsed.weekId);
    if (
      parsed.schemaVersion !== 1 ||
      weekIdText !== parsed.weekId ||
      !WEEK_ID_RE.test(weekIdText)
    ) {
      return null;
    }
    // SAFETY: isRecord + schemaVersion===1 + the week-id checks above pin the
    // on-disk contract this module writes; remaining fields are schema-fixed.
    return parsed as WeeklyDreamSynthesisArtifact;
  } catch (err) {
    // SAFETY: readFile rejects with a Node ErrnoException carrying `.code`.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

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
    force?: boolean;
    maxOutputLinks?: number;
    maxNeighborsPerHubForPairing?: number;
  } = {},
): Promise<{ weekId: string; missingLinks: CrossDomainMissingLink[]; reportPath: string | null }> {
  const weekId = options.weekId ?? isoWeekId(new Date());
  const caps = options.graphCaps ?? DEFAULT_DREAM_GRAPH_CAPS;
  // Strict reads: a persisted suggestion must never be derived from an edge
  // list silently emptied by an I/O error — a hidden edge would fabricate a
  // "missing" link. ENOENT still reads as an empty graph.
  const edgeParts: GraphEdge[][] = await Promise.all([
    caps.entityGraph ? readEdgesStrict(memoryDir, "entity") : Promise.resolve([]),
    caps.timeGraph ? readEdgesStrict(memoryDir, "time") : Promise.resolve([]),
    caps.causalGraph ? readEdgesStrict(memoryDir, "causal") : Promise.resolve([]),
  ]);
  const edgesRaw = edgeParts.flat();
  const undirected = graphEdgesToUndirected(edgesRaw);
  const graphFingerprint = fingerprintUndirectedEdges(undirected);
  const reportPath =
    undirected.length === 0 ? null : weeklyDreamSynthesisReportPath(memoryDir, weekId);

  if (reportPath && !options.force) {
    const existing = await readWeeklyDreamArtifact(reportPath);
    if (
      existing &&
      existing.weekId === weekId &&
      existing.graphFingerprint === graphFingerprint &&
      Array.isArray(existing.missingLinks)
    ) {
      return { weekId, missingLinks: existing.missingLinks, reportPath };
    }
  }

  const nodes = collectNodeIds(undirected);
  const missingLinks = detectCrossDomainMissingLinks(
    nodes,
    undirected,
    options.minSharedNeighbors ?? DEFAULT_MIN_SHARED_NEIGHBORS,
    {
      maxOutputLinks: options.maxOutputLinks,
      maxNeighborsPerHubForPairing: options.maxNeighborsPerHubForPairing,
    },
  );

  if (undirected.length === 0) {
    return { weekId, missingLinks, reportPath: null };
  }

  const artifact: WeeklyDreamSynthesisArtifact = {
    schemaVersion: 1,
    weekId,
    generatedAt: new Date().toISOString(),
    graphFingerprint,
    missingLinks,
  };
  await mkdir(path.dirname(reportPath!), { recursive: true });
  await writeFileAtomically(reportPath!, `${JSON.stringify(artifact, null, 2)}\n`);
  return { weekId, missingLinks, reportPath };
}