/**
 * Agentic watercooler: opt-in cross-project recall discovery (G27).
 *
 * A recall that names `watercooler: true` also reports patterns that recur
 * across projects: memories of other projects that say nearly the same thing
 * as each other, or as what this recall found in its own project.
 *
 * Project isolation is not changed by it:
 * - Off unless the recall asks. Without the flag no other project is read and
 *   the response has no `watercooler` field.
 * - With the flag, the recalled `context`, `results` and `memoryIds` are the
 *   same as without it. The patterns travel in a field of their own.
 * - The other projects are read through `memory_search` with `scope: "all"`,
 *   so the caller sees only namespaces it may already read and no private
 *   memory it could not already search. A token that may not call
 *   `memory_search` gets nothing.
 * - It runs once per request, after the recall, under that request's own
 *   token. It is not part of the recall that identical concurrent callers
 *   share, is not stored for idempotent replay, and keeps the request out of
 *   the HTTP response cache: what one caller may read is never handed to
 *   another.
 * - A failure or a slow search never fails the recall; the field says why it
 *   is empty.
 */

/** Hits asked of the all-readable search for one discovery. */
export const WATERCOOLER_SEARCH_LIMIT = 40;
/** Longest the search may hold up the recall that asked for it. */
export const WATERCOOLER_TIMEOUT_MS = 3000;
const MAX_PATTERNS = 5;
export const MAX_MEMBERS_PER_PATTERN = 4;
const MAX_SHARED_TERMS = 8;
const MAX_SNIPPET_CHARS = 280;
/** Terms two texts must share before they can be one pattern. */
const MIN_SHARED_TERMS = 3;
/** Shared terms over the smaller text's terms. */
const MIN_OVERLAP = 0.5;

// A Set, not a Record: terms come from memory text, and a term such as
// "constructor" must not read as a stopword off Object.prototype.
const STOPWORDS: ReadonlySet<string> = new Set([
  "about",
  "after",
  "again",
  "also",
  "and",
  "are",
  "because",
  "been",
  "before",
  "being",
  "but",
  "can",
  "could",
  "did",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "her",
  "his",
  "how",
  "into",
  "its",
  "just",
  "more",
  "most",
  "not",
  "now",
  "one",
  "only",
  "other",
  "our",
  "out",
  "over",
  "per",
  "should",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "too",
  "use",
  "used",
  "uses",
  "using",
  "very",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

/**
 * The project a namespace belongs to, or null when it is not a project
 * namespace. Coding namespaces are `[<principal>-]project-<id>[-branch-<name>]`;
 * every branch and every principal of a project is that one project.
 */
export function watercoolerProjectKey(namespace: string | undefined): string | null {
  if (!namespace) return null;
  let start = 0;
  if (!namespace.startsWith("project-")) {
    const at = namespace.indexOf("-project-");
    if (at < 0) return null;
    start = at + 1;
  }
  const rest = namespace.slice(start);
  const branch = rest.indexOf("-branch-");
  const key = branch < 0 ? rest : rest.slice(0, branch);
  return key.length > "project-".length ? key : null;
}

/**
 * The terms of a text: lower-cased words of three or more characters, less
 * stopwords, with common endings cut so "cached" and "caching" are one term.
 */
export function watercoolerTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    let term = raw;
    if (term.length > 5) {
      if (term.endsWith("ing")) term = term.slice(0, -3);
      else if (term.endsWith("ed") || term.endsWith("es")) term = term.slice(0, -2);
      else if (term.endsWith("s")) term = term.slice(0, -1);
    }
    terms.add(term);
  }
  return terms;
}

export interface WatercoolerHit {
  path: string;
  namespace?: string;
  score: number;
  snippet: string;
}

export interface WatercoolerPatternMember {
  /** Project the memory belongs to. */
  project: string;
  namespace: string;
  path: string;
  snippet: string;
  score: number;
}

export interface WatercoolerPattern {
  /** Terms the members have in common, most widely shared first. */
  sharedTerms: string[];
  /** The other projects the pattern was found in. */
  projects: string[];
  /** True when a memory of this recall says nearly the same thing. */
  touchesThisRecall: boolean;
  members: WatercoolerPatternMember[];
}

export interface WatercoolerSearchRequest {
  query: string;
  scope: "all";
  principal: string;
  maxResults: number;
}

export interface WatercoolerSearchResult {
  results: readonly WatercoolerHit[];
  inventoryComplete?: boolean;
}

export interface WatercoolerDiscovery {
  patterns: WatercoolerPattern[];
  /** Other projects that had a hit for the query. */
  projectsSeen: number;
  /** False when the namespace inventory could not be listed in full. */
  inventoryComplete: boolean;
  /** Why the mode could not run, when it could not. */
  unavailable?: string;
}

function sharedTermCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  return shared;
}

/** True when two term sets are near enough to be one pattern. */
function similar(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const shared = sharedTermCount(a, b);
  return shared >= MIN_SHARED_TERMS && shared / Math.min(a.size, b.size) >= MIN_OVERLAP;
}

/**
 * Find the patterns in a set of all-readable search hits.
 *
 * A hit takes part only when it belongs to a project other than this
 * recall's own. Hits are grouped around the best-scored hit they resemble; a
 * group is a pattern when it spans two or more other projects, or one other
 * project and a memory this recall returned.
 */
export function discoverWatercoolerPatterns(input: {
  hits: readonly WatercoolerHit[];
  /** Namespaces this recall read: its own namespace and those of its results. */
  homeNamespaces: readonly (string | undefined)[];
  /** Paths this recall returned; a hit for one of them is not a discovery. */
  homePaths: readonly string[];
  /** Text of the memories this recall returned. */
  homeTexts: readonly string[];
}): Pick<WatercoolerDiscovery, "patterns" | "projectsSeen"> {
  const homeProjects = new Set<string>();
  for (const namespace of input.homeNamespaces) {
    const key = watercoolerProjectKey(namespace);
    if (key) homeProjects.add(key);
  }
  const homePaths = new Set(input.homePaths);
  const homeTerms = input.homeTexts.map(watercoolerTerms).filter((terms) => terms.size >= MIN_SHARED_TERMS);

  interface Candidate {
    member: WatercoolerPatternMember;
    terms: Set<string>;
  }
  const candidates: Candidate[] = [];
  const projectsSeen = new Set<string>();
  for (const hit of input.hits) {
    const project = watercoolerProjectKey(hit.namespace);
    if (!project || !hit.namespace || homeProjects.has(project) || homePaths.has(hit.path)) continue;
    projectsSeen.add(project);
    const terms = watercoolerTerms(hit.snippet);
    if (terms.size < MIN_SHARED_TERMS) continue;
    candidates.push({
      terms,
      member: {
        project,
        namespace: hit.namespace,
        path: hit.path,
        snippet: hit.snippet.slice(0, MAX_SNIPPET_CHARS),
        score: Number.isFinite(hit.score) ? hit.score : 0,
      },
    });
  }
  // Best score first; the path breaks ties so the grouping is deterministic.
  candidates.sort((a, b) => b.member.score - a.member.score || a.member.path.localeCompare(b.member.path));

  const groups: Candidate[][] = [];
  for (const candidate of candidates) {
    const group = groups.find(([seed]) => seed !== undefined && similar(seed.terms, candidate.terms));
    if (group) group.push(candidate);
    else groups.push([candidate]);
  }

  const patterns: WatercoolerPattern[] = [];
  for (const group of groups) {
    const seed = group[0];
    if (!seed) continue;
    const projects = [...new Set(group.map(({ member }) => member.project))].sort();
    const touching = homeTerms.filter((terms) => similar(seed.terms, terms));
    if (projects.length < 2 && touching.length === 0) continue;
    const others = [...group.slice(1).map(({ terms }) => terms), ...touching];
    const sharedTerms = [...seed.terms]
      .map((term) => ({ term, count: others.filter((terms) => terms.has(term)).length }))
      .filter(({ count }) => count > 0)
      .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
      .slice(0, MAX_SHARED_TERMS)
      .map(({ term }) => term);
    patterns.push({
      sharedTerms,
      projects,
      touchesThisRecall: touching.length > 0,
      members: group.slice(0, MAX_MEMBERS_PER_PATTERN).map(({ member }) => member),
    });
  }
  // Widest pattern first, then the one whose best member scored highest.
  patterns.sort(
    (a, b) =>
      b.projects.length - a.projects.length ||
      (b.members[0]?.score ?? 0) - (a.members[0]?.score ?? 0) ||
      (a.members[0]?.path ?? "").localeCompare(b.members[0]?.path ?? "")
  );
  return { patterns: patterns.slice(0, MAX_PATTERNS), projectsSeen: projectsSeen.size };
}

/**
 * Run the mode for one recall. Returns undefined unless the recall opted in,
 * so the default response carries no trace of it.
 *
 * `search` is the service's own `memory_search`: it authorizes the caller
 * against every namespace it returns. `searchAllowed` is the caller's token
 * permission for the `memory_search` operation, which the transport checks
 * for a direct call and this path must check for itself.
 */
export async function runWatercoolerDiscovery(options: {
  requested: boolean | undefined;
  query: string;
  authenticatedPrincipal: string | undefined;
  searchAllowed: boolean;
  homeNamespaces: readonly (string | undefined)[];
  homePaths: readonly string[];
  homeTexts: readonly string[];
  search(request: WatercoolerSearchRequest): Promise<WatercoolerSearchResult>;
  timeoutMs?: number;
}): Promise<WatercoolerDiscovery | undefined> {
  if (options.requested !== true) return undefined;
  const empty = { patterns: [], projectsSeen: 0, inventoryComplete: false };
  const principal = options.authenticatedPrincipal?.trim();
  if (!principal) return { ...empty, unavailable: "an authenticated principal is required" };
  if (!options.searchAllowed) {
    return { ...empty, unavailable: "token is not permitted to call operation: memory_search" };
  }
  if (!options.query.trim()) return { ...empty, unavailable: "the recall has no query" };
  const request: WatercoolerSearchRequest = {
    query: options.query,
    scope: "all",
    principal,
    maxResults: WATERCOOLER_SEARCH_LIMIT,
  };
  const timeoutMs = options.timeoutMs ?? WATERCOOLER_TIMEOUT_MS;
  const { promise, resolve, reject } = Promise.withResolvers<WatercoolerSearchResult>();
  const timer = setTimeout(() => reject(new Error(`the search took longer than ${timeoutMs} ms`)), timeoutMs);
  try {
    // Started inside a then so a search that throws before returning a promise is caught too.
    void Promise.resolve()
      .then(() => options.search(request))
      .then(resolve, reject);
    const found = await promise;
    return {
      ...discoverWatercoolerPatterns({
        hits: found.results,
        homeNamespaces: options.homeNamespaces,
        homePaths: options.homePaths,
        homeTexts: options.homeTexts,
      }),
      inventoryComplete: found.inventoryComplete === true,
    };
  } catch (err) {
    return { ...empty, unavailable: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
