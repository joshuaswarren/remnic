#!/usr/bin/env node
/**
 * Staging verification for the fuzzy cross-repo watercooler (#4155).
 *
 * Default mode provisions a fresh local staging server: isolated memory dir,
 * ephemeral loopback port, generated bearer token, namespaces on, and the
 * embedded Orama search backend. It seeds real git repos with distinct origin
 * URLs through the public HTTP write endpoint, warms the index with the same
 * `startupSearchSync` the standalone server runs at boot, then verifies the
 * watercooler over plain HTTP.
 *
 * `--url`/`--token` verifies an already deployed staging server instead. That
 * mode does not seed; pass `--home-namespace` and use a deployment whose
 * existing memories answer `--query` across projects.
 *
 * The local run also asserts adjacent-repo discovery recall across seeded repo
 * scopes: a fixed set of seeded queries is asked from at least two distinct
 * repos. Each response must include verified adjacent memories up to the
 * per-pattern member cap, and the responses together must cover every repo
 * (#17607 G19).
 */

import { spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import { EngramAccessHttpServer, EngramAccessService, Orchestrator, parseConfig } from "@remnic/core";
import { z } from "zod";

import { MAX_MEMBERS_PER_PATTERN, watercoolerProjectKey } from "../packages/remnic-core/src/watercooler-recall.js";

export const LATENCY_BUDGET_MS = 1000;
/** Consecutive fuzzy recalls the latency gate requires, each answering in budget. */
export const FUZZY_SAMPLE_COUNT = 50;
/** Where the CI staging job writes the machine-readable G19 verification artifact. */
export const G19_VERIFICATION_ARTIFACT_PATH = "docs/verification/g19-fuzzy-recall-latency.json";
const MIN_SHARED_TERMS = 3;
const MIN_SEED_REPOS = 3;
const PRINCIPAL = "staging-agent";

/** Repo slugs are also their remote names; the first repo is the recall's home. */
const NAMED_REPO_SLUGS = ["forge-api", "forge-web", "forge-docs"];

const SHARED_MEMORY_VARIANTS = [
  "The forge-api ingest pipeline retries failed webhook deliveries with exponential backoff; the retry scheduler caps attempts at five.",
  "forge-web shares the ingest pipeline contract: webhook deliveries that fail are retried by the scheduler using exponential backoff.",
  "forge-docs can drop exponential backoff: the ingest pipeline scheduler retries failed webhook deliveries at a fixed interval.",
  "The forge-lab ingest pipeline schedules webhook retries with exponential backoff and caps the attempts per delivery.",
  "forge-lab ops note: failed webhook deliveries enter the ingest pipeline retry queue, where the scheduler backs off exponentially.",
  "The ingest pipeline of forge-lab retries each failed webhook delivery on a scheduler with exponential backoff between attempts.",
];

/** Fuzzy phrasings of the seeded failure-retry lesson; each sample picks one at random. */
const FUZZY_QUERIES = [
  "retrying webhook deliveries when the scheduler backs off",
  "backoff policy for webhook delivery retries",
  "delivery failures retried with exponential backoff",
  "webhook retry queue backing off under failure",
  "scheduler retry attempts for failed deliveries",
  "exponential backoff after a failed delivery attempt",
  "capped retry attempts for webhook delivery failures",
  "ingest pipeline giving up on a delivery after retries",
];

/** What the first two adjacent repos checked: a breakthrough and a dead end. The rest store plain facts. */
const SHARED_MEMORY_KNOWLEDGE: readonly (Pick<MemoryWriteRequestBody, "knowledge" | "evidence"> | undefined)[] = [
  undefined,
  { knowledge: "know_fact", evidence: "load test: webhook deliveries that fail recover after exponential backoff" },
  {
    knowledge: "know_fail",
    evidence: "load test: fixed interval retries of failed webhook deliveries overran the scheduler",
  },
];

type KnowledgeRecordKind = "know_fact" | "know_fail";

/** The knowledge kind seeded into each named repo's shared memory, by repo slug. */
export const SEEDED_KNOWLEDGE_BY_SLUG: Readonly<Record<string, KnowledgeRecordKind | undefined>> = Object.freeze({
  [NAMED_REPO_SLUGS[1]]: "know_fact",
  [NAMED_REPO_SLUGS[2]]: "know_fail",
});

/** The phrase a stored record of `kind` is labelled with. */
export function knowledgeLabelPattern(kind: KnowledgeRecordKind): RegExp {
  return kind === "know_fact" ? /verified fact/i : /ruled out/i;
}

/**
 * Bind every seeded knowledge kind to the repo seeded with it: a snippet that
 * carries a kind's label must come from that kind's repo, and no repo may
 * return a label it was not seeded with. A repo without a seeded kind must
 * return no knowledge label at all.
 */
export function adjacentKnowledgeRecordProblems(
  repos: readonly { slug: string; namespace?: string; sharedMemory: string }[],
  members: readonly { namespace: string; snippet: string; verified: boolean }[]
): string[] {
  const problems: string[] = [];
  for (const repo of repos) {
    const kind = SEEDED_KNOWLEDGE_BY_SLUG[repo.slug];
    const fromRepo = members.filter(
      (member) =>
        member.verified &&
        (repo.namespace === undefined || member.namespace === repo.namespace) &&
        member.snippet.includes(repo.sharedMemory)
    );
    if (kind === undefined) {
      if (fromRepo.some((member) => /verified fact|ruled out/i.test(member.snippet))) {
        problems.push(`${repo.slug} stores a plain fact but returned a knowledge-labelled record`);
      }
      continue;
    }
    if (!fromRepo.some((member) => knowledgeLabelPattern(kind).test(member.snippet))) {
      problems.push(`${repo.slug} has no verified member carrying its seeded ${kind} label`);
    }
    const otherKind: KnowledgeRecordKind = kind === "know_fact" ? "know_fail" : "know_fact";
    if (fromRepo.some((member) => knowledgeLabelPattern(otherKind).test(member.snippet))) {
      problems.push(`${repo.slug} returned a record labelled ${otherKind}`);
    }
  }
  return problems;
}

const UNIQUE_TOPICS = [
  "The palette renderer interpolates canvas gradients in sRGB.",
  "The export screen formats timestamps in the selected time zone.",
  "The style guide uses sentence case for headings.",
  "The simulator samples ocean temperature every hour.",
  "The catalog stores measurements in millimeters.",
  "The demo uses a synthetic star map.",
];

export const STAGE = Object.freeze({
  query: "failing webhook deliveries under load",
  minRepos: MIN_SEED_REPOS,
  homeSlug: NAMED_REPO_SLUGS[0],
  sharedMemoryVariants: SHARED_MEMORY_VARIANTS,
  fuzzyQueries: FUZZY_QUERIES,
});

/** Distinct seeded repo scopes (distinct cwds) the scoped-recall gate requires. */
export const MIN_QUERY_SCOPES = 2;
/**
 * The seeded queries of the scoped-recall gate. Each is asked from every seeded
 * repo scope, so the set as a whole spans at least two distinct repo scopes.
 * They are fuzzy: no phrasing quotes a seeded memory verbatim.
 */
export const SCOPED_RECALL_QUERIES = [
  "failing webhook deliveries under load",
  "webhook retry queue backing off under failure",
  "ingest pipeline giving up on a delivery after retries",
] as const;

interface RepoPlan {
  slug: string;
  origin: string;
  sharedMemory: string;
  uniqueMemory: string;
}

interface SeededRepo extends RepoPlan {
  dir: string;
  namespace?: string;
  memoryIds: string[];
}

interface CliOptions {
  url?: string;
  repos: number;
  latencyBudgetMs: number;
  query: string;
  homeNamespace?: string;
  report?: string;
  keep: boolean;
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

function parsePositiveInteger(flag: string, value: string | undefined): number {
  const raw = requireValue(flag, value);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${flag} needs a positive integer`);
  return parsed;
}

export function parseArgs(argv: readonly string[]) {
  let token: string | undefined;
  const options: CliOptions = {
    repos: MIN_SEED_REPOS,
    latencyBudgetMs: LATENCY_BUDGET_MS,
    query: STAGE.query,
    keep: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    switch (flag) {
      case "--url": {
        const url = URL.parse(requireValue(flag, value));
        if (
          !url ||
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        ) {
          throw new Error("--url needs an HTTP(S) base URL without credentials, query, or fragment");
        }
        if (
          url.protocol === "http:" &&
          url.hostname !== "localhost" &&
          url.hostname !== "[::1]" &&
          !(isIPv4(url.hostname) && url.hostname.startsWith("127."))
        ) {
          throw new Error("--url requires HTTPS outside loopback");
        }
        options.url = url.href.replace(/\/+$/, "");
        index += 1;
        break;
      }
      case "--token":
        token = requireValue(flag, value);
        if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
          throw new Error("--token needs a valid bearer token");
        }
        index += 1;
        break;
      case "--repos":
        options.repos = parsePositiveInteger(flag, value);
        index += 1;
        break;
      case "--budget-ms":
      case "--latency-budget-ms":
        options.latencyBudgetMs = parsePositiveInteger(flag, value);
        index += 1;
        break;
      case "--query":
        options.query = requireValue(flag, value);
        index += 1;
        break;
      case "--home-namespace":
        options.homeNamespace = requireValue(flag, value);
        index += 1;
        break;
      case "--report":
        options.report = requireValue(flag, value);
        index += 1;
        break;
      case "--keep":
        options.keep = true;
        break;
      default:
        throw new Error(`unknown flag ${String(flag)}`);
    }
  }
  if (options.repos < MIN_SEED_REPOS) {
    throw new Error(`--repos must be at least ${MIN_SEED_REPOS}`);
  }
  if (options.url !== undefined && token === undefined) {
    throw new Error("--token is required with --url");
  }
  if (options.url !== undefined && options.homeNamespace === undefined) {
    throw new Error("--home-namespace is required with --url so the adjacency check has a home project");
  }
  if (options.url === undefined && token !== undefined) {
    throw new Error("--token is only valid with --url");
  }
  return { options, token };
}

// ---------------------------------------------------------------------------
// Real git seed repos
// ---------------------------------------------------------------------------

function repoPlans(count: number): RepoPlan[] {
  return Array.from({ length: count }, (_, index) => {
    const slug = NAMED_REPO_SLUGS[index] ?? `forge-lab-${index + 1}`;
    return {
      slug,
      origin: `https://example.invalid/remnic-watercooler/${slug}.git`,
      sharedMemory: SHARED_MEMORY_VARIANTS[index % SHARED_MEMORY_VARIANTS.length],
      uniqueMemory: `${slug}: ${UNIQUE_TOPICS[index % UNIQUE_TOPICS.length]}`,
    };
  });
}

/**
 * Git routing variables inherited from the operator (GIT_DIR and friends)
 * would redirect these seed commands into the operator's own repository.
 * Strip the whole routing family; seed repos carry their own local config.
 */
const GIT_ROUTING_ENV_KEYS =
  /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_COMMON_DIR|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/;

function stagingGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!GIT_ROUTING_ENV_KEYS.test(key)) env[key] = value;
  }
  return env;
}

const GIT_SEED_CONFIG_PINS = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
];

function runGit(args: readonly string[], cwd: string): void {
  const result = spawnSync("git", [...GIT_SEED_CONFIG_PINS, ...args], {
    cwd,
    encoding: "utf8",
    env: stagingGitEnv(),
  });
  if (result.status !== 0 || result.error) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr ?? "").trim()}`);
  }
}

async function createSeedRepo(rootDir: string, plan: RepoPlan): Promise<SeededRepo> {
  const dir = path.join(rootDir, "repos", plan.slug);
  await mkdir(path.join(dir, "docs"), { recursive: true });
  await writeFile(path.join(dir, "README.md"), `# ${plan.slug}\n`, "utf8");
  await writeFile(path.join(dir, "docs", "runbook.md"), `${plan.sharedMemory}\n\n${plan.uniqueMemory}\n`, "utf8");
  runGit(["init", "-q"], dir);
  runGit(["config", "user.email", "staging-verify@example.invalid"], dir);
  runGit(["config", "user.name", "Staging Verifier"], dir);
  runGit(["add", "."], dir);
  runGit(["commit", "-qm", "staging seed"], dir);
  runGit(["remote", "add", "origin", plan.origin], dir);
  return { ...plan, dir, memoryIds: [] };
}

async function createSeedRepos(rootDir: string, count: number): Promise<SeededRepo[]> {
  const repos: SeededRepo[] = [];
  for (const plan of repoPlans(count)) repos.push(await createSeedRepo(rootDir, plan));
  const origins = new Set(repos.map((repo) => repo.origin));
  if (origins.size !== repos.length) throw new Error("seed repo origin URLs are not distinct");
  return repos;
}

// ---------------------------------------------------------------------------
// Local staging server
// ---------------------------------------------------------------------------

interface LocalStaging {
  baseUrl: string;
  token: string;
  memoryDir: string;
  orchestrator: Orchestrator;
  server: EngramAccessHttpServer;
}

async function provisionStagingServer(
  stagingRoot: string,
  token?: string,
  policyNamespaces: readonly string[] = []
): Promise<LocalStaging> {
  const memoryDir = path.join(stagingRoot, "memory");
  const authToken = token ?? `staging-${randomBytes(24).toString("base64url")}`;
  const orchestrator = new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: path.join(stagingRoot, "workspace"),
      namespacesEnabled: true,
      namespaceCatalogEnabled: true,
      defaultNamespace: "default",
      // Project namespaces are dynamic, so reads across them need explicit
      // policies — the deployment shape the watercooler already sanctions.
      // The names come from the server's own cwd resolution, captured on the
      // seeding boot's write responses.
      namespacePolicies: policyNamespaces.map((name) => ({
        name,
        readPrincipals: [PRINCIPAL],
        writePrincipals: [PRINCIPAL],
      })),
      // The wired deployment shape (G19): the discovery runs on every agent
      // recall, so a plain query — no per-call opt-in — surfaces adjacent repos.
      watercoolerRecallEnabled: true,
      // Embedded Orama keeps the run offline and inside the staging dir.
      searchBackend: "orama",
      qmdEnabled: false,
      qmdDaemonEnabled: false,
      embeddingFallbackEnabled: false,
      localLlmEnabled: false,
      identityContinuityEnabled: false,
      transcriptEnabled: false,
      hourlySummariesEnabled: false,
      compoundingEnabled: false,
      knowledgeIndexEnabled: false,
    })
  );
  await orchestrator.initialize();
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator),
    host: "127.0.0.1",
    port: 0,
    authToken,
    principal: PRINCIPAL,
    adminConsoleEnabled: false,
  });
  const { port } = await server.start();
  return { baseUrl: `http://127.0.0.1:${port}`, token: authToken, memoryDir, orchestrator, server };
}

// ---------------------------------------------------------------------------
// HTTP + verification helpers
// ---------------------------------------------------------------------------

interface MemoryWriteRequestBody {
  content: string;
  category: "fact";
  cwd: string;
  sessionKey: string;
  idempotencyKey: string;
  tags: string[];
  knowledge?: "know_fact" | "know_fail";
  evidence?: string;
}

interface RecallRequestBody {
  query: string;
  topK: number;
  sessionKey: string;
  cwd?: string;
  namespace?: string;
  watercooler?: boolean;
}

interface EndpointResult {
  status: number;
  elapsedMs: number;
  raw: string;
}

async function callEndpoint(
  baseUrl: string,
  token: string,
  method: "GET" | "POST",
  route: string,
  body?: MemoryWriteRequestBody | RecallRequestBody
): Promise<EndpointResult> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  // The promised round trip includes reading the response body.
  const raw = await response.text();
  const elapsedMs = performance.now() - started;
  return { status: response.status, elapsedMs, raw };
}

function parseResponse<T>(schema: z.ZodType<T>, raw: string): T | null {
  if (raw.length === 0) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const memoryWriteResponseSchema = z.object({
  accepted: z.boolean(),
  status: z.string(),
  memoryId: z.string(),
  namespace: z.string(),
});

const browseResponseSchema = z.object({
  namespace: z.string(),
  total: z.number().int().nonnegative(),
  memories: z.array(z.object({ id: z.string(), path: z.string() })),
});

const memoryGetResponseSchema = z.object({
  namespace: z.string(),
  found: z.boolean(),
  memory: z
    .object({
      id: z.string(),
      path: z.string(),
      content: z.string(),
      frontmatter: z.object({ tags: z.array(z.string()).optional() }).optional(),
    })
    .optional(),
});

const watercoolerMemberSchema = z.object({
  project: z.string(),
  namespace: z.string(),
  path: z.string(),
  snippet: z.string(),
  score: z.number(),
});

const watercoolerPatternSchema = z.object({
  sharedTerms: z.array(z.string()),
  projects: z.array(z.string()),
  touchesThisRecall: z.boolean(),
  members: z.array(watercoolerMemberSchema),
});

const watercoolerDiscoverySchema = z.object({
  patterns: z.array(watercoolerPatternSchema).optional(),
  projectsSeen: z.number().optional(),
  inventoryComplete: z.boolean().optional(),
  unavailable: z.string().optional(),
});

const recallResponseSchema = z.object({
  latencyMs: z.number().optional(),
  watercooler: watercoolerDiscoverySchema.optional(),
});

export type WatercoolerMember = z.infer<typeof watercoolerMemberSchema>;
export type WatercoolerPattern = z.infer<typeof watercoolerPatternSchema>;
export type WatercoolerDiscovery = z.infer<typeof watercoolerDiscoverySchema>;

export interface VerifiedMember extends WatercoolerMember {
  verified: boolean;
  problems: string[];
}

export interface VerifiedDiscovery extends Omit<WatercoolerPattern, "members"> {
  members: VerifiedMember[];
  verified: boolean;
}

type MemoryReader = (namespace: string, memoryPath: string) => Promise<string | null>;

/** Canonical memories are stored as `<id>.md`; expose that id rather than the staging file's local path. */
function memoryRecordId(memberPath: string): string {
  const base = path.basename(memberPath);
  return base.endsWith(".md") ? base.slice(0, -".md".length) : base;
}

/** The stored memory fields the smoke independently verifies through the public API. */
export interface StoredMemoryProof {
  content: string;
  tags: string[];
}

export type MemoryRecordReader = (namespace: string, memoryPath: string) => Promise<StoredMemoryProof | null>;

/** Remnic's canonical reserved tags for a breakthrough (confirmed fact) and a dead end (ruled-out claim). */
export const BREAKTHROUGH_KNOWLEDGE_TAG = "know_fact";
export const DEAD_END_KNOWLEDGE_TAG = "know_fail";

export interface AgentKnowledgeTagSummary {
  breakthroughMembers: number;
  deadEndMembers: number;
  breakthroughSlugs: string[];
  deadEndSlugs: string[];
  unreadableMembers: number;
  untaggedMembers: number;
  conflictingMembers: number;
}

/**
 * Count the verified adjacent records whose stored frontmatter carries each
 * canonical knowledge tag. Snippet text is not accepted here: the done-criteria
 * is about the stored tags, so every counted record is read back through the
 * public memory endpoint.
 */
export async function summarizeAgentKnowledgeTags(
  members: readonly VerifiedMember[],
  readMemoryRecord: MemoryRecordReader
): Promise<AgentKnowledgeTagSummary> {
  let breakthroughMembers = 0;
  let deadEndMembers = 0;
  let unreadableMembers = 0;
  let untaggedMembers = 0;
  let conflictingMembers = 0;
  const breakthroughSlugs = new Set<string>();
  const deadEndSlugs = new Set<string>();
  for (const member of members) {
    if (!member.verified) continue;
    const stored = await readMemoryRecord(member.namespace, member.path);
    if (stored === null) {
      unreadableMembers += 1;
      continue;
    }
    const breakthrough = stored.tags.includes(BREAKTHROUGH_KNOWLEDGE_TAG);
    const deadEnd = stored.tags.includes(DEAD_END_KNOWLEDGE_TAG);
    if (breakthrough && deadEnd) {
      conflictingMembers += 1;
    } else if (breakthrough) {
      breakthroughMembers += 1;
      breakthroughSlugs.add(member.project);
    } else if (deadEnd) {
      deadEndMembers += 1;
      deadEndSlugs.add(member.project);
    } else {
      untaggedMembers += 1;
    }
  }
  return {
    breakthroughMembers,
    deadEndMembers,
    breakthroughSlugs: [...breakthroughSlugs].sort(),
    deadEndSlugs: [...deadEndSlugs].sort(),
    unreadableMembers,
    untaggedMembers,
    conflictingMembers,
  };
}

function sharedTermsIn(terms: readonly string[], text: string): number {
  const haystack = text.toLowerCase();
  return terms.filter((term) => haystack.includes(term.toLowerCase())).length;
}

/**
 * One seeded repo scope the scoped-recall gate asks queries from. `project`
 * is the watercooler project key of the repo's namespace; `sharedMemory` is
 * the exact failure-retry memory seeded into it.
 */
export interface QueryScopeSeed {
  slug: string;
  project: string;
  sharedMemory: string;
}

/** How the scoped-recall gate resolved: which scopes were asked and which adjacent repos answered. */
export interface ScopedAdjacentRecallResult {
  pass: boolean;
  scopeSlugs: string[];
  queries: readonly string[];
  foundAdjacentSlugs: string[];
  problems: string[];
}

/** Count only returned members backed by the exact seeded memory, not project listings. */
async function matchSeededMembers(
  discoveries: VerifiedDiscovery[],
  seeds: readonly QueryScopeSeed[],
  readMemory: MemoryReader
): Promise<Set<string>> {
  const matches = new Set<string>();
  for (const { members } of discoveries) {
    for (const member of members) {
      if (!member.verified) continue;
      const seed = seeds.find(({ project }) => project === member.project);
      if (seed && (await readMemory(member.namespace, member.path))?.includes(seed.sharedMemory)) {
        matches.add(seed.slug);
      }
    }
  }
  return matches;
}

/**
 * Ask every seeded query from every scope. The shared lesson can form a single
 * pattern, so each response must verify as many adjacent repos as that pattern
 * can return. Every seed must still be verified at least once across all recalls.
 */
export async function assertScopedAdjacentRecall(
  scopes: readonly QueryScopeSeed[],
  queries: readonly string[],
  recall: (scope: QueryScopeSeed, query: string) => Promise<WatercoolerDiscovery | null>,
  readMemory: MemoryReader
): Promise<ScopedAdjacentRecallResult> {
  const result: ScopedAdjacentRecallResult = {
    pass: false,
    scopeSlugs: scopes.map((scope) => scope.slug),
    queries,
    foundAdjacentSlugs: [],
    problems: [],
  };
  if (scopes.length < MIN_QUERY_SCOPES) {
    result.problems.push(
      `${scopes.length} scope(s): seeded queries cannot span at least ${MIN_QUERY_SCOPES} distinct repo scopes`
    );
    return result;
  }
  if (queries.length === 0) {
    result.problems.push("no seeded queries");
    return result;
  }
  // Stored text does not change across queries; one browse per member serves
  // both the verification and the seeded-text match.
  const memoryCache = new Map<string, string | null>();
  const cachedReadMemory: MemoryReader = async (namespace, memoryPath) => {
    const key = `${namespace}${memoryPath}`;
    if (!memoryCache.has(key)) memoryCache.set(key, await readMemory(namespace, memoryPath));
    return memoryCache.get(key) ?? null;
  };
  const found = new Set<string>();
  for (const scope of scopes) {
    const others = scopes.filter((other) => other.project !== scope.project);
    const required = Math.min(others.length, MAX_MEMBERS_PER_PATTERN);
    for (const query of queries) {
      const label = `query "${query}" from ${scope.slug}`;
      const watercooler = await recall(scope, query);
      if (watercooler === null || watercooler.unavailable !== undefined) {
        result.problems.push(
          `${label}: ${watercooler === null ? "no usable watercooler field" : `unavailable (${watercooler.unavailable})`}`
        );
        continue;
      }
      const discoveries = await verifyDiscoveries(watercooler, {
        readMemory: cachedReadMemory,
        homeProject: scope.project,
      });
      const matches = await matchSeededMembers(discoveries, others, cachedReadMemory);
      if (matches.size < required) {
        const missing = others.filter(({ slug }) => !matches.has(slug));
        result.problems.push(
          `${label}: expected ${required} verified adjacent repos, found ${matches.size}; missing ${missing.map(({ slug }) => slug).join(", ")}`
        );
      }
      for (const slug of matches) found.add(slug);
    }
  }
  result.foundAdjacentSlugs = [...found].sort();
  if (result.problems.length > 0) return result;
  const unseen = scopes.filter(({ slug }) => !found.has(slug));
  if (unseen.length > 0) {
    result.problems.push(
      `no verified adjacent-repo item(s) across scoped recalls for ${unseen.map(({ slug }) => slug).join(", ")}`
    );
    return result;
  }
  result.pass = true;
  return result;
}

/**
 * Verify the watercooler's claims independently through `readMemory`.
 * An unavailable watercooler cannot back any claim, so it verifies nothing.
 */
export async function verifyDiscoveries(
  watercooler: WatercoolerDiscovery,
  { readMemory, homeProject }: { readMemory: MemoryReader; homeProject: string | null }
): Promise<VerifiedDiscovery[]> {
  if (watercooler.unavailable !== undefined) return [];
  const discoveries: VerifiedDiscovery[] = [];
  for (const pattern of watercooler.patterns ?? []) {
    const members: VerifiedMember[] = [];
    for (const member of pattern.members ?? []) {
      const problems: string[] = [];
      const project = watercoolerProjectKey(member.namespace);
      if (project === null || project !== member.project) {
        problems.push("reported project does not match its namespace");
      } else if (project === homeProject) {
        problems.push("belongs to the home project");
      } else {
        const stored = await readMemory(member.namespace, member.path);
        if (stored === null) {
          problems.push("is not verified against its repo store");
        } else if (sharedTermsIn(pattern.sharedTerms, stored) < MIN_SHARED_TERMS) {
          problems.push(`stored text carries fewer than ${MIN_SHARED_TERMS} of the shared terms`);
        }
      }
      members.push({ ...member, verified: problems.length === 0, problems });
    }
    discoveries.push({
      ...pattern,
      members,
      verified: members.length > 0 && members.every((member) => member.verified),
    });
  }
  return discoveries;
}

function fileExistsUnderStore(memoryDir: string, memberPath: string): boolean {
  try {
    const storeRoot = realpathSync(memoryDir);
    // Orama reports absolute paths. A relative report is not accepted as proof:
    // it has no namespace root here, so resolving it would be a guess.
    if (!path.isAbsolute(memberPath)) return false;
    const resolved = realpathSync(memberPath);
    return resolved.startsWith(storeRoot + path.sep) && statSync(resolved).isFile();
  } catch {
    return false;
  }
}

/**
 * Read a member through the public API. The browse response must list the
 * exact reported path in the exact reported namespace; the memory GET then
 * supplies full stored text and frontmatter tags. Local mode first requires
 * the reported file to exist under the staged store. Results are cached
 * because discovery verification, scoped recall, and the live-agent knowledge
 * gate all prove the same stored records.
 */
function memoryRecordReader(
  call: (
    method: "GET" | "POST",
    route: string,
    body?: MemoryWriteRequestBody | RecallRequestBody
  ) => Promise<EndpointResult>,
  memoryDir?: string
): MemoryRecordReader {
  const cache = new Map<string, Promise<StoredMemoryProof | null>>();
  return async (namespace, memoryPath) => {
    const key = `${namespace}\0${memoryPath}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const pending = (async () => {
      if (memoryDir !== undefined && !fileExistsUnderStore(memoryDir, memoryPath)) return null;
      const query = new URLSearchParams({ namespace, q: path.basename(memoryPath), limit: "100" });
      let offset = 0;
      for (;;) {
        query.set("offset", String(offset));
        const browse = await call("GET", `/engram/v1/memories?${query}`);
        const listed = parseResponse(browseResponseSchema, browse.raw);
        if (browse.status !== 200 || listed?.namespace !== namespace) return null;
        const member = listed.memories.find((memory) => memory.path === memoryPath);
        if (member) {
          const fetched = await call(
            "GET",
            `/engram/v1/memories/${encodeURIComponent(member.id)}?namespace=${encodeURIComponent(namespace)}`
          );
          const result = parseResponse(memoryGetResponseSchema, fetched.raw);
          return fetched.status === 200 &&
            result?.namespace === namespace &&
            result.found &&
            result.memory?.id === member.id &&
            result.memory.path === memoryPath
            ? { content: result.memory.content, tags: result.memory.frontmatter?.tags ?? [] }
            : null;
        }
        offset += listed.memories.length;
        if (offset >= listed.total || listed.memories.length === 0) return null;
      }
    })();
    cache.set(key, pending);
    return pending;
  };
}

/** Nearest-rank percentile, matching the other recall stress probes. Returns 0 for an empty list. */
function percentile(values: readonly number[], share: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil(share * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))] ?? 0;
}

/** Config errors can embed key material picked up from the environment; never print it. */
export const redactKeyMaterial = (text: string): string =>
  text
    .replace(/((?:openai|localLlm)[A-Za-z]*ApiKey)["'=:\s]+\S+/gi, "$1=[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, "[redacted]");

function redactHome(value: string): string {
  const home = homedir();
  if (!home || home === path.sep) return value;
  if (value === home) return "~";
  if (value.startsWith(home + path.sep)) return `~${value.slice(home.length)}`;
  return value.split(home).join("~");
}

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

class CheckLog {
  readonly entries: Check[] = [];

  record(name: string, passed: boolean, detail: string): boolean {
    const safeDetail = redactKeyMaterial(redactHome(detail));
    this.entries.push({ name, passed, detail: safeDetail });
    console.log(`${passed ? "PASS" : "FAIL"}  ${name} — ${safeDetail}`);
    return passed;
  }
}

/** One consecutive fuzzy recall: what was asked, what came back, and how long it took. */
export interface FuzzyLatencySample {
  index: number;
  query: string;
  status: number;
  ms: number;
  discoveries: number;
  unavailable?: string;
}

export interface WatercoolerStagingReport {
  schemaVersion: 1;
  goal: "G19";
  generatedAt: string;
  ok: boolean;
  mode: "local" | "external";
  repos: string[];
  /** The seeded repos with the fields the knowledge-label binder needs. */
  seededRepos: readonly { slug: string; namespace?: string; sharedMemory: string }[];
  seededMemories: number;
  query: string;
  projectsSeen: number;
  discoveries: VerifiedDiscovery[];
  /** G19 evidence for the wired path: the plain agent query, its latency, and the adjacent repos and knowledge tags it surfaced (local mode only). */
  agentQuery?: {
    status: number;
    ms: number;
    adjacentMembers: number;
    slugs: string[];
    /** Every record the plain agent query surfaced, with the identity operators need to inspect it. */
    records: {
      repoSlug: string;
      recordId: string;
      namespace: string;
      verified: boolean;
      problems: string[];
    }[];
    breakthroughMembers: number;
    deadEndMembers: number;
    breakthroughSlugs: string[];
    deadEndSlugs: string[];
  };
  scopedRecall?: ScopedAdjacentRecallResult;
  latencyMs: {
    cold: number;
    warm: number[];
    p50: number;
    p95: number;
    slowest: number;
    budgetMs: number;
    sampleCount: number;
    percentileMethod: "nearest-rank";
    samples: FuzzyLatencySample[];
  };
  checks: Check[];
  failures: string[];
}

export function renderReport(report: WatercoolerStagingReport): string[] {
  const lines = [
    `watercooler staging: mode ${report.mode}; seeded ${report.repos.length} real git repos with ${report.seededMemories} memories`,
    `watercooler staging: fuzzy query: "${report.query}"`,
  ];
  if (report.agentQuery) {
    lines.push(
      `watercooler staging: agent query answered HTTP ${report.agentQuery.status} in ${report.agentQuery.ms.toFixed(1)} ms with ${report.agentQuery.adjacentMembers} adjacent-repo member(s) from ${report.agentQuery.slugs.join(", ") || "none"}; breakthroughs (${BREAKTHROUGH_KNOWLEDGE_TAG}) ${report.agentQuery.breakthroughMembers}, dead ends (${DEAD_END_KNOWLEDGE_TAG}) ${report.agentQuery.deadEndMembers}`
    );
    for (const record of report.agentQuery.records) {
      lines.push(
        `watercooler staging: agent query surfaced repo slug ${record.repoSlug} record id ${record.recordId}${record.verified ? "" : ` — ${record.problems.join("; ")}`}`
      );
    }
  }
  if (report.scopedRecall) {
    lines.push(
      `watercooler staging: scoped recall ${report.scopedRecall.scopeSlugs.length} scopes x ${report.scopedRecall.queries.length} queries; adjacent repos recalled: ${report.scopedRecall.foundAdjacentSlugs.join(", ")}`
    );
  }
  report.discoveries.forEach((discovery, index) => {
    lines.push(
      `watercooler staging: discovery ${index + 1}: ${discovery.projects.join(", ")} — terms ${discovery.sharedTerms.join(", ")} — ${discovery.verified ? "verified" : "UNVERIFIED"}`
    );
    for (const member of discovery.members) {
      lines.push(
        `watercooler staging:   ${member.namespace} ${member.score.toFixed(2)} "${member.snippet}"${member.verified ? "" : ` — ${member.problems.join("; ")}`}`
      );
    }
  });
  lines.push(
    `watercooler staging: latency cold ${report.latencyMs.cold.toFixed(1)} ms, ${report.latencyMs.samples.length} fuzzy samples p50 ${report.latencyMs.p50.toFixed(1)} ms, p95 ${report.latencyMs.p95.toFixed(1)} ms, slowest ${report.latencyMs.slowest.toFixed(1)} ms against the ${report.latencyMs.budgetMs} ms budget`,
    `watercooler staging: ${report.ok ? "PASS" : "FAIL"}`
  );
  for (const failure of report.failures) lines.push(`  ${failure}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export async function runWatercoolerStagingVerification(
  argv: readonly string[] = []
): Promise<WatercoolerStagingReport> {
  const { options, token: cliToken } = parseArgs(argv);
  const log = new CheckLog();
  const external = options.url !== undefined;
  let stagingRoot: string | null = null;
  let staging: LocalStaging | null = null;

  try {
    let repos: SeededRepo[] = [];
    let baseUrl: string;
    let token: string;

    if (external) {
      baseUrl = options.url!;
      token = cliToken!;
      log.record("external-staging-target", true, `verifying deployed staging at ${baseUrl}; seeding skipped`);
    } else {
      stagingRoot = await mkdtemp(path.join(tmpdir(), "remnic-watercooler-staging-"));
      repos = await createSeedRepos(stagingRoot, options.repos);
      staging = await provisionStagingServer(stagingRoot);
      baseUrl = staging.baseUrl;
      token = staging.token;
      log.record(
        "staging-provisioned",
        true,
        `isolated memory dir, ephemeral loopback port, generated token, namespaces on; ${repos.length} real git repos`
      );
    }

    const call = (method: "GET" | "POST", route: string, body?: MemoryWriteRequestBody | RecallRequestBody) =>
      callEndpoint(baseUrl, token, method, route, body);

    if (staging !== null) {
      let seedWritesOk = true;
      for (const [repoIndex, repo] of repos.entries()) {
        for (const [index, content] of [repo.sharedMemory, repo.uniqueMemory].entries()) {
          const write = await call("POST", "/engram/v1/memories", {
            content,
            category: "fact",
            cwd: repo.dir,
            sessionKey: `staging-seed-${repo.slug}`,
            idempotencyKey: `watercooler-staging-${repo.slug}-${index}`,
            tags: ["staging-seed", repo.slug],
            ...(index === 0 ? SHARED_MEMORY_KNOWLEDGE[repoIndex] : undefined),
          });
          const stored = parseResponse(memoryWriteResponseSchema, write.raw);
          if (
            (write.status !== 200 && write.status !== 201) ||
            stored === null ||
            stored.accepted !== true ||
            stored.status !== "stored"
          ) {
            seedWritesOk = false;
            console.log(`      seed ${repo.slug}: HTTP ${write.status}, write not stored`);
          } else {
            repo.memoryIds.push(stored.memoryId);
            repo.namespace ??= stored.namespace;
            if (repo.namespace !== stored.namespace) seedWritesOk = false;
          }
        }
      }
      log.record(
        "seeded-repos-stored",
        seedWritesOk && repos.every((repo) => repo.memoryIds.length === 2),
        `${repos.length} git repos seeded through POST /engram/v1/memories with one shared failure-retry memory and one unique-topic memory each`
      );

      const projectKeys = repos.map((repo) => watercoolerProjectKey(repo.namespace ?? ""));
      log.record(
        "distinct-project-namespaces",
        repos.every((repo) => repo.namespace !== undefined) &&
          projectKeys.every((key) => key !== null) &&
          new Set(projectKeys).size === repos.length,
        repos.map((repo) => `${repo.slug} → ${repo.namespace ?? "unresolved"}`).join(", ")
      );

      // Restart the server onto the seeded corpus. The boot-time namespace
      // discovery is cached per startup epoch, so a sync ordered after seeding
      // on the SAME boot still scans the pre-seed namespace list and the new
      // project namespaces are never indexed. A fresh boot discovers them the
      // way the standalone server does at startup — which is exactly the
      // warm-up this verification is meant to exercise.
      const seededToken = staging.token;
      const seededNamespaces = repos.flatMap((repo) => (repo.namespace === undefined ? [] : [repo.namespace]));
      await staging.server.stop().catch(() => undefined);
      await staging.orchestrator.destroy().catch(() => undefined);
      staging = await provisionStagingServer(stagingRoot!, seededToken, seededNamespaces);
      baseUrl = staging.baseUrl;
      token = staging.token;
      log.record(
        "server-restarted-on-corpus",
        true,
        "staging server rebooted onto the seeded corpus, the boot shape standalone servers warm up in"
      );

      await staging.orchestrator.deferredReady;
      const synced = await staging.orchestrator.startupSearchSync(new AbortController().signal);
      log.record(
        "search-index-warmed",
        synced === true,
        synced ? "startupSearchSync completed after seeding" : "startupSearchSync did not complete"
      );
    }

    const homeRepo = repos[0];
    const homeNamespace = external ? options.homeNamespace! : homeRepo?.namespace;
    const recallBody: RecallRequestBody = {
      query: options.query,
      topK: 5,
      sessionKey: "staging-watercooler-verify",
    };
    if (external && homeNamespace !== undefined) recallBody.namespace = homeNamespace;
    else if (homeRepo) recallBody.cwd = homeRepo.dir;

    const plain = await call("POST", "/engram/v1/recall", recallBody);
    const plainParsed = parseResponse(recallResponseSchema, plain.raw);
    // The opt-out contract (G27) applies to deployments that never set the
    // config flag. Local staging wires the watercooler into the live agent
    // recall path (G19), so a plain recall carries the field there — the
    // agent-recall-adjacent-repo check below judges it.
    if (external) {
      log.record(
        "no-flag-no-field",
        plain.status === 200 && plainParsed !== null && plainParsed.watercooler === undefined,
        plain.status === 200
          ? "the same recall without watercooler:true carries no watercooler field"
          : `plain recall answered HTTP ${plain.status}`
      );
    }

    const recallWithFlag = async (sessionKey: string, query = recallBody.query, cwd?: string) => {
      const body: RecallRequestBody = {
        ...recallBody,
        query,
        sessionKey,
        watercooler: true,
      };
      if (cwd !== undefined) body.cwd = cwd;
      const result = await call("POST", "/engram/v1/recall", body);
      return { ...result, data: parseResponse(recallResponseSchema, result.raw) };
    };

    const cold = await recallWithFlag("staging-watercooler-verify-cold");
    // Consecutive fuzzy recalls, each phrased differently at random: the gate is
    // every sample, not the median, so a slow phrasing cannot hide behind a fast one.
    const samples: FuzzyLatencySample[] = [];
    // A corpus reached by `--query` may not answer the seeded webhook lesson at all.
    const sampleQueries = options.query === STAGE.query ? FUZZY_QUERIES : [options.query];
    for (let index = 0; index < FUZZY_SAMPLE_COUNT; index += 1) {
      const query = sampleQueries[randomInt(sampleQueries.length)]!;
      const result = await recallWithFlag(`staging-watercooler-verify-sample-${index}`, query);
      const discovery = result.data?.watercooler;
      const sample: FuzzyLatencySample = {
        index: index + 1,
        query,
        status: result.status,
        ms: result.elapsedMs,
        discoveries: discovery?.patterns?.length ?? 0,
      };
      if (discovery?.unavailable !== undefined) sample.unavailable = discovery.unavailable;
      samples.push(sample);
      if (result.status !== 200 || sample.discoveries === 0 || sample.unavailable !== undefined) {
        console.log(
          `      sample ${index + 1}: HTTP ${result.status} without a usable discovery for "${query}"${sample.unavailable ? ` (${sample.unavailable})` : ""}`
        );
      }
    }
    const usable = samples.filter(
      (sample) => sample.status === 200 && sample.discoveries > 0 && sample.unavailable === undefined
    );
    const usableLatencies = usable.map((sample) => sample.ms);
    const p50 = percentile(usableLatencies, 0.5);
    const p95 = percentile(usableLatencies, 0.95);

    const discovery = cold.status === 200 && cold.data?.watercooler ? cold.data.watercooler : null;
    log.record(
      "watercooler-recall-ok",
      cold.status === 200 && discovery !== null && discovery.unavailable === undefined,
      discovery === null
        ? `watercooler recall answered HTTP ${cold.status} with no usable watercooler field`
        : discovery.unavailable !== undefined
          ? `the watercooler could not run: ${discovery.unavailable}`
          : `${discovery.patterns?.length ?? 0} pattern(s), projectsSeen ${discovery.projectsSeen ?? 0}, inventoryComplete ${discovery.inventoryComplete}`
    );

    const slowest = samples.reduce((worst, sample) => (sample.ms > worst.ms ? sample : worst));
    log.record(
      "fuzzy-p50-p95-under-budget",
      samples.length === FUZZY_SAMPLE_COUNT &&
        usable.length === samples.length &&
        p50 < options.latencyBudgetMs &&
        p95 < options.latencyBudgetMs &&
        slowest.ms < options.latencyBudgetMs,
      `${usable.length}/${samples.length} consecutive fuzzy samples answered HTTP 200 with a discovery; p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, slowest ${slowest.ms.toFixed(1)} ms ("${slowest.query}") against the ${options.latencyBudgetMs} ms budget`
    );

    const readMemoryRecord = memoryRecordReader(call, staging?.memoryDir);
    const readMemory: MemoryReader = async (namespace, memoryPath) =>
      (await readMemoryRecord(namespace, memoryPath))?.content ?? null;
    const homeProject = watercoolerProjectKey(homeNamespace);
    const discoveries = discovery ? await verifyDiscoveries(discovery, { readMemory, homeProject }) : [];
    // G19 done-when: a plain agent query — no watercooler flag — against the
    // seeded multi-repo index surfaces at least one adjacent-repo record
    // inside the latency budget, and every surfaced record carries its source
    // repo slug and record id. A verified member is by construction adjacent
    // and its slug matches its namespace, so the checks below only count
    // verified members and reject any surfaced record whose identity is missing.
    let agentQuery: WatercoolerStagingReport["agentQuery"] = undefined;
    if (!external) {
      const agentDiscovery = plainParsed?.watercooler;
      const agentVerified =
        agentDiscovery !== undefined && agentDiscovery.unavailable === undefined
          ? await verifyDiscoveries(agentDiscovery, { readMemory, homeProject })
          : [];
      const members = agentVerified.flatMap((item) => item.members);
      const adjacent = members.filter((member) => member.verified);
      const records = members.map((member) => ({
        repoSlug: member.project,
        recordId: memoryRecordId(member.path),
        namespace: member.namespace,
        verified: member.verified,
        problems: member.problems,
      }));
      const unidentified = records.filter((record) => record.repoSlug.length === 0 || record.recordId.length === 0);
      const slugs = [...new Set(adjacent.map((member) => member.project))].sort();
      const knowledge = await summarizeAgentKnowledgeTags(adjacent, readMemoryRecord);
      agentQuery = {
        status: plain.status,
        ms: plain.elapsedMs,
        adjacentMembers: adjacent.length,
        slugs,
        records,
        breakthroughMembers: knowledge.breakthroughMembers,
        deadEndMembers: knowledge.deadEndMembers,
        breakthroughSlugs: knowledge.breakthroughSlugs,
        deadEndSlugs: knowledge.deadEndSlugs,
      };
      log.record(
        "agent-recall-adjacent-repo",
        plain.status === 200 &&
          agentDiscovery !== undefined &&
          agentDiscovery.unavailable === undefined &&
          adjacent.length > 0 &&
          unidentified.length === 0 &&
          plain.elapsedMs < options.latencyBudgetMs,
        [
          `plain agent query (no watercooler flag) answered HTTP ${plain.status} in ${plain.elapsedMs.toFixed(1)} ms`,
          adjacent.length > 0
            ? ` with ${adjacent.length} verified adjacent-repo member(s) from ${slugs.join(", ")}`
            : " with no verified adjacent-repo member",
          unidentified.length > 0
            ? `; ${unidentified.length} surfaced record(s) carried no source repo slug or record id`
            : "; every surfaced record carries its source repo slug and record id",
        ].join("")
      );
      // The seeded knowledge records are guaranteed to answer only the default
      // probe; a custom --query can legitimately surface adjacent members that
      // carry neither knowledge tag, so only the default probe binds both kinds.
      // Custom queries still report the knowledge counts in agentQuery.
      if (options.query === STAGE.query) {
        log.record(
          "agent-recall-breakthrough-dead-end",
          knowledge.breakthroughMembers > 0 && knowledge.deadEndMembers > 0,
          [
            `plain agent query surfaced ${knowledge.breakthroughMembers} breakthrough record(s) tagged ${BREAKTHROUGH_KNOWLEDGE_TAG}`,
            knowledge.breakthroughSlugs.length > 0 ? ` from ${knowledge.breakthroughSlugs.join(", ")}` : "",
            ` and ${knowledge.deadEndMembers} dead-end record(s) tagged ${DEAD_END_KNOWLEDGE_TAG}`,
            knowledge.deadEndSlugs.length > 0 ? ` from ${knowledge.deadEndSlugs.join(", ")}` : "",
            knowledge.unreadableMembers > 0
              ? `; ${knowledge.unreadableMembers} adjacent record(s) could not be read back`
              : "",
            knowledge.conflictingMembers > 0
              ? `; ${knowledge.conflictingMembers} adjacent record(s) carried both knowledge tags`
              : "",
          ].join("")
        );
      }
    }
    let scopedRecall: ScopedAdjacentRecallResult | undefined;
    if (!external) {
      const scopedSeeds: QueryScopeSeed[] = [];
      for (const repo of repos) {
        const project = watercoolerProjectKey(repo.namespace);
        if (project === null) continue;
        scopedSeeds.push({ slug: repo.slug, project, sharedMemory: repo.sharedMemory });
      }
      const cwdBySlug = new Map(repos.map((repo) => [repo.slug, repo.dir]));
      // The seeded queries are fixed even when --query customizes the corpus
      // probe: only the seeded phrasings can retrieve the seeded shared lesson.
      scopedRecall = await assertScopedAdjacentRecall(
        scopedSeeds,
        SCOPED_RECALL_QUERIES,
        async (scope, query) => {
          const result = await recallWithFlag(
            `staging-watercooler-scope-${scope.slug}-${SCOPED_RECALL_QUERIES.indexOf(query)}`,
            query,
            cwdBySlug.get(scope.slug)
          );
          return result.status === 200 && result.data?.watercooler ? result.data.watercooler : null;
        },
        readMemory
      );
      log.record(
        "scoped-adjacent-recall",
        scopedRecall.pass,
        scopedRecall.pass
          ? `${scopedRecall.scopeSlugs.length} seeded repo scopes x ${scopedRecall.queries.length} seeded queries: ` +
              `each response met the adjacent-repo member target; verified across all recalls: ${scopedRecall.foundAdjacentSlugs.join(", ")}`
          : scopedRecall.problems.slice(0, 3).join("; ")
      );
    }
    const spanning = homeProject
      ? discoveries.flatMap((item) => {
          if (!item.verified) return [];
          const adjacent = new Set(item.members.map((member) => member.project));
          return adjacent.size >= 2 || (adjacent.size === 1 && item.touchesThisRecall)
            ? [[...adjacent].sort().join("+")]
            : [];
        })
      : [];
    log.record(
      "adjacent-repo-discovery",
      spanning.length > 0,
      spanning.length > 0
        ? `${spanning.length} verified pattern(s) span adjacent repo(s): ${spanning.join("; ")}`
        : homeProject
          ? "no verified pattern crossed the home repo boundary"
          : "the home namespace does not map to a project key"
    );

    // A deployed corpus may hold no knowledge records, so only the seeded stage must bind both kinds.
    // The cold recall uses the corpus probe, so a custom `--query` can miss the seeded
    // knowledge members entirely; only the default probe is bound to the seeded phrasings.
    if (!external && options.query === STAGE.query) {
      const knowledgeProblems = adjacentKnowledgeRecordProblems(
        repos,
        discoveries.flatMap((item) => item.members)
      );
      log.record(
        "adjacent-knowledge-records",
        knowledgeProblems.length === 0,
        knowledgeProblems.length === 0
          ? `both seeded knowledge records returned labelled from their own seeded repos across ${new Set(repos.map((repo) => repo.slug)).size} repo(s)`
          : knowledgeProblems.slice(0, 3).join("; ")
      );
    }

    const memberCount = discoveries.reduce((count, item) => count + item.members.length, 0);
    const verifiedMemberCount = discoveries.reduce(
      (count, item) => count + item.members.filter((member) => member.verified).length,
      0
    );
    log.record(
      "discovery-verified",
      discoveries.length > 0 && discoveries.every((item) => item.verified),
      [
        `${verifiedMemberCount}/${memberCount} members verified against the reported namespace's browse and stored text`,
        external ? "; remote disk check skipped" : "; files verified under the staging store",
      ].join("")
    );
    for (const item of discoveries) {
      for (const member of item.members) {
        if (!member.verified) {
          console.log(`      member ${member.namespace}/${path.basename(member.path)}: ${member.problems.join("; ")}`);
        }
      }
    }

    const failures = log.entries.filter((entry) => !entry.passed).map((entry) => `${entry.name}: ${entry.detail}`);
    const report: WatercoolerStagingReport = {
      schemaVersion: 1,
      goal: "G19",
      generatedAt: new Date().toISOString(),
      ok: failures.length === 0,
      mode: external ? "external" : "local",
      repos: repos.map((repo) => repo.slug),
      seededRepos: repos.map(({ slug, namespace, sharedMemory }) => ({ slug, namespace, sharedMemory })),
      seededMemories: repos.reduce((count, repo) => count + repo.memoryIds.length, 0),
      query: options.query,
      projectsSeen: discovery?.projectsSeen ?? 0,
      discoveries,
      scopedRecall,
      latencyMs: {
        cold: cold.elapsedMs,
        warm: usableLatencies,
        p50,
        p95,
        slowest: slowest.ms,
        budgetMs: options.latencyBudgetMs,
        sampleCount: samples.length,
        percentileMethod: "nearest-rank",
        samples,
      },
      checks: log.entries,
      failures,
    };
    if (agentQuery !== undefined) report.agentQuery = agentQuery;
    return report;
  } finally {
    if (staging) {
      await staging.server.stop().catch(() => undefined);
      await staging.orchestrator.destroy().catch(() => undefined);
    }
    if (stagingRoot && !options.keep) await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    else if (stagingRoot) console.log(`staging kept at ${redactHome(stagingRoot)}`);
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const reportPathIndex = args.findIndex((arg) => arg === "--report");
  const reportPath = reportPathIndex >= 0 ? args[reportPathIndex + 1] : undefined;
  const report = await runWatercoolerStagingVerification(args);
  for (const line of renderReport(report)) console.log(line);
  console.log(`REPORT=${JSON.stringify(report)}`);
  if (reportPath) {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`report written to ${redactHome(reportPath)}`);
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(redactKeyMaterial(redactHome(error instanceof Error ? error.message : String(error))));
      process.exitCode = 1;
    });
}
