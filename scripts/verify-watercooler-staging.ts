/**
 * Staging verification for the fuzzy cross-repo watercooler (G27, PR #4129).
 *
 * Goal: the fuzzy cross-repo watercooler endpoint must answer in under a
 * second and return at least one verified adjacent-repo discovery from three
 * or more seeded repos.
 *
 * Default mode provisions a fresh local staging instance: an isolated memory
 * store under the OS temp dir and a real `EngramAccessHttpServer` on an
 * ephemeral loopback port with a generated bearer token and namespaces on.
 * The script seeds real git repos (default three, distinct origin URLs) whose
 * memories share one failure-retry pattern plus one topic of their own, then
 * verifies over plain HTTP:
 *
 *  1. A `watercooler: true` recall against the home repo answers within the
 *     latency budget (client-measured round trip, default 1000 ms).
 *  2. The response carries a pattern spanning an adjacent (non-home) repo.
 *  3. Every member of the best such pattern is verified against the staged
 *     store: the memory file exists under the reported repo's namespace and
 *     really contains the pattern's shared terms.
 *  4. The same recall without the flag carries no `watercooler` field.
 *
 * Point `--url`/`--token` at an already-running staging server to verify that
 * deployment instead. Seeding is skipped there; member verification falls
 * back to the memory browse API.
 *
 * Usage:
 *   npm run verify:watercooler-staging
 *   node scripts/with-source-conditions.mjs node scripts/pnpm.mjs exec tsx \
 *     scripts/verify-watercooler-staging.ts --repos 4 --keep \
 *     --report /tmp/watercooler-staging-report.json
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
// Home/adjacent repo keys are derived with the server's own rule
// (watercooler-recall.ts): deployed namespaces can carry a principal or
// team prefix (`<principal>-project-<id>`, `team-<id>-project-<hash>`)
// before the `-branch-` suffix, and stripping only the suffix let a member
// in `team-b-project-x` read as adjacent to a home of `team-a-project-x` —
// the adjacency check passed without ever leaving the home project.
import { watercoolerProjectKey } from "../packages/remnic-core/src/watercooler-recall.js";

import {
  EngramAccessHttpServer,
  EngramAccessService,
  Orchestrator,
  parseConfig,
  projectNamespaceName,
  resolveGitContext,
} from "@remnic/core";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

interface Options {
  url?: string;
  repos: number;
  latencyBudgetMs: number;
  query: string;
  homeNamespace?: string;
  report?: string;
  keep: boolean;
}

const MIN_SEED_REPOS = 3;
/** The watercooler's own bar: two texts are one pattern at 3 shared terms. */
const MIN_SHARED_TERMS = 3;
const SHARED_QUERY = "ingest pipeline webhook retry exponential backoff scheduler";
const STAGING_PRINCIPAL = "staging-seeder";
const NAMED_REPO_SLUGS = ["forge-api", "forge-web", "forge-docs"];

function parseArgs(argv: readonly string[]) {
  const options: Options = { repos: MIN_SEED_REPOS, latencyBudgetMs: 1000, query: SHARED_QUERY, keep: false };
  let token: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--url":
        options.url = requireValue(flag, value);
        i += 1;
        break;
      case "--token":
        token = requireValue(flag, value);
        i += 1;
        break;
      case "--home-namespace":
        options.homeNamespace = requireValue(flag, value);
        i += 1;
        break;
      case "--query":
        options.query = requireValue(flag, value);
        i += 1;
        break;
      case "--report":
        options.report = requireValue(flag, value);
        i += 1;
        break;
      case "--repos":
        options.repos = parseCount(flag, value, options.repos);
        i += 1;
        break;
      case "--latency-budget-ms":
        options.latencyBudgetMs = parseCount(flag, value, options.latencyBudgetMs);
        i += 1;
        break;
      case "--keep":
        options.keep = true;
        break;
      default:
        throw new Error(`unknown flag ${String(flag)}`);
    }
  }
  if (options.repos < MIN_SEED_REPOS) {
    throw new Error(
      `--repos must be at least ${MIN_SEED_REPOS} (the goal verifies discovery from ${MIN_SEED_REPOS}+ seeded repos)`
    );
  }
  if (options.url !== undefined && token === undefined) {
    throw new Error("--token is required when --url points at a deployed staging server");
  }
  if (options.url !== undefined && options.homeNamespace === undefined) {
    throw new Error(
      "--home-namespace is required when --url points at a deployed staging server " +
        "(the home repo's namespace; a -branch- suffix is stripped before project comparison)"
    );
  }
  return { options, token };
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.length === 0) throw new Error(`${flag} needs a value`);
  return value;
}

function parseCount(flag: string, value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (value === undefined || value === "" || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} needs a positive integer`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Seeded repos
// ---------------------------------------------------------------------------

interface RepoPlan {
  slug: string;
  origin: string;
  /** Fuzzy variant of the shared failure-retry pattern, different per repo. */
  sharedTopicMemory: string;
}

/** A topic only one repo holds, so the discovery cannot be "everything". */
const SEED_UNIQUE_TOPIC_TEMPLATE =
  "Only {slug} holds this: the palette renderer interpolates canvas gradients in sRGB before rasterizing thumbnails.";
const SHARED_TOPIC_VARIANTS = [
  "The forge-api ingest pipeline retries failed webhook deliveries with exponential backoff; the retry scheduler caps attempts at five.",
  "forge-web shares the ingest pipeline contract: webhook deliveries that fail are retried by the scheduler using exponential backoff.",
  "forge-docs records that the ingest pipeline retry scheduler applies exponential backoff to failed webhook delivery attempts.",
  "The forge-lab ingest pipeline schedules webhook retries with exponential backoff and caps the attempts per delivery.",
  "forge-lab ops note: failed webhook deliveries enter the ingest pipeline retry queue, where the scheduler backs off exponentially.",
  "The ingest pipeline of forge-lab retries each failed webhook delivery on a scheduler with exponential backoff between attempts.",
];

function repoPlan(count: number): RepoPlan[] {
  return Array.from({ length: count }, (_, index) => {
    const slug = NAMED_REPO_SLUGS[index] ?? `forge-lab-${index + 1}`;
    return {
      slug,
      origin: `https://github.com/acme-forge/${slug}.git`,
      sharedTopicMemory: SHARED_TOPIC_VARIANTS[index % SHARED_TOPIC_VARIANTS.length],
    };
  });
}

interface SeededRepo extends RepoPlan {
  dir: string;
  namespace: string;
  memoryIds: string[];
}

/**
 * Git routing config from the operator's environment (GIT_DIR and friends)
 * would make the seed commands act on the operator's own repository, and the
 * operator's signing/hook config could block the synthetic seed commits, so
 * every seed invocation strips routing variables and pins the settings it
 * depends on.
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
  "core.hooksPath=/dev/null",
];

function runGit(args: readonly string[], cwd: string): void {
  const result = spawnSync("git", [...GIT_SEED_CONFIG_PINS, ...args], { cwd, encoding: "utf8", env: stagingGitEnv() });
  if (result.status !== 0 || result.error) {
    throw new Error(`git ${args.join(" ")} failed in ${redactHome(cwd)}: ${(result.stderr ?? "").trim()}`);
  }
}

async function createSeedRepo(rootDir: string, plan: RepoPlan): Promise<string> {
  const dir = path.join(rootDir, "repos", plan.slug);
  await mkdir(path.join(dir, "docs"), { recursive: true });
  await writeFile(
    path.join(dir, "README.md"),
    `# ${plan.slug}\n\nStaging seed repo for the watercooler verification.\n`,
    "utf8"
  );
  await writeFile(
    path.join(dir, "docs", "runbook.md"),
    // One shared failure-retry memory plus one topic only this repo holds.
    `${plan.sharedTopicMemory}\n\n${SEED_UNIQUE_TOPIC_TEMPLATE.replaceAll("{slug}", plan.slug)}\n`,
    "utf8"
  );
  runGit(["init", "-q"], dir);
  runGit(["config", "user.email", "staging-verify@example.com"], dir);
  runGit(["config", "user.name", "Staging Verifier"], dir);
  runGit(["add", "."], dir);
  runGit(["commit", "-qm", "staging seed"], dir);
  runGit(["remote", "add", "origin", plan.origin], dir);
  return dir;
}

async function seedRepos(stagingRoot: string, plans: readonly RepoPlan[]): Promise<SeededRepo[]> {
  const seeded: SeededRepo[] = [];
  for (const plan of plans) {
    const dir = await createSeedRepo(stagingRoot, plan);
    // The same resolver the server uses for `cwd` auto-resolution, so the
    // namespace the script seeds is the namespace the recall resolves to.
    // Its invoker gets the same filtered env as the seed commands: GIT_DIR
    // inherited here would resolve the operator's repository, not this one.
    const gitContext = await resolveGitContext(dir, {
      invoker: (invokerCwd, invokerArgs, invokeOptions) => {
        if (invokeOptions?.abortSignal?.aborted) throw new Error("git context resolution aborted");
        const result = spawnSync("git", invokerArgs, {
          cwd: invokerCwd,
          encoding: "utf8",
          env: stagingGitEnv(),
          timeout: 30_000,
        });
        if (result.error) return { stdout: "", stderr: "", exitCode: 1 };
        return {
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          exitCode: result.status ?? 1,
        };
      },
    });
    if (!gitContext) throw new Error(`no git context for ${redactHome(dir)}`);
    const namespace = projectNamespaceName(gitContext.projectId);
    seeded.push({ ...plan, dir, namespace, memoryIds: [] });
  }
  const namespaces = new Set(seeded.map((repo) => repo.namespace));
  if (namespaces.size !== seeded.length) {
    throw new Error("seeded repos collided on one project namespace; use distinct origin URLs");
  }
  return seeded;
}

// ---------------------------------------------------------------------------
// Staging server (default mode)
// ---------------------------------------------------------------------------

interface StagingServer {
  baseUrl: string;
  token: string;
  memoryDir: string;
  orchestrator: Orchestrator;
  server: EngramAccessHttpServer;
}

async function provisionStagingServer(stagingRoot: string, repos: readonly SeededRepo[]): Promise<StagingServer> {
  const memoryDir = path.join(stagingRoot, "memory");
  const token = `staging-${randomBytes(24).toString("base64url")}`;
  const config = parseConfig({
    memoryDir,
    workspaceDir: path.join(stagingRoot, "workspace"),
    namespacesEnabled: true,
    defaultNamespace: "default",
    namespacePolicies: repos.map((repo) => ({
      name: repo.namespace,
      readPrincipals: ["*"],
      writePrincipals: [STAGING_PRINCIPAL],
    })),
    qmdEnabled: false,
    // The watercooler reads through the caller's own memory_search, which is
    // backend-backed: the embedded Orama index keeps staging offline,
    // deterministic, and inside the staging memory dir.
    searchBackend: "orama",
    embeddingFallbackEnabled: false,
    recallPlannerEnabled: false,
    sharedContextEnabled: false,
    recallBudgetChars: 4000,
  });
  const orchestrator = new Orchestrator(config);
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator),
    port: 0,
    authToken: token,
    principal: STAGING_PRINCIPAL,
    adminConsoleEnabled: false,
  });
  const status = await server.start();
  return {
    baseUrl: `http://127.0.0.1:${status.port}`,
    token,
    memoryDir,
    orchestrator,
    server,
  };
}

// ---------------------------------------------------------------------------
// HTTP client + JSON narrowing
// ---------------------------------------------------------------------------

interface RecallRequestBody {
  query: string;
  topK: number;
  sessionKey: string;
  namespace?: string;
  cwd?: string;
  watercooler?: true;
}

interface MemoryWriteBody {
  content: string;
  category: string;
  namespace: string;
  tags: string[];
}

interface EndpointResult<T> {
  status: number;
  elapsedMs: number;
  /** Schema-parsed body, or null when the response was not the expected shape. */
  data: T | null;
  /** The raw body text, for failure details. */
  raw: string;
}

/** One HTTP call whose JSON body is validated by `schema` at the boundary. */
async function callEndpoint<T>(
  schema: z.ZodType<T>,
  baseUrl: string,
  token: string,
  method: "GET" | "POST",
  pathname: string,
  body?: RecallRequestBody | MemoryWriteBody
): Promise<EndpointResult<T>> {
  const started = performance.now();
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  // The latency budget covers the promised complete round trip, so the clock
  // stops only after the body has been fully read.
  const raw = await response.text();
  const elapsedMs = performance.now() - started;
  let data: T | null = null;
  if (raw.length > 0) {
    try {
      // A non-JSON body leaves data null; `raw` carries it for the failure detail.
      const parsed = schema.safeParse(JSON.parse(raw));
      if (parsed.success) data = parsed.data;
    } catch {
      // Non-JSON body: data stays null.
    }
  }
  return { status: response.status, elapsedMs, data, raw };
}

// ---------------------------------------------------------------------------
// Response contracts — each HTTP payload is parsed once, at the boundary
// ---------------------------------------------------------------------------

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
  patterns: z.array(watercoolerPatternSchema),
  projectsSeen: z.number(),
  inventoryComplete: z.boolean(),
  unavailable: z.string().optional(),
});

const recallResponseSchema = z.object({
  latencyMs: z.number().optional(),
  watercooler: watercoolerDiscoverySchema.optional(),
});

const memoryWriteResponseSchema = z.object({
  accepted: z.boolean(),
  status: z.string(),
  memoryId: z.string().optional(),
});

const memoryGetResponseSchema = z.object({
  found: z.boolean(),
  memory: z.object({ id: z.string(), content: z.string() }).optional(),
});

type WatercoolerMember = z.infer<typeof watercoolerMemberSchema>;

// ---------------------------------------------------------------------------
// Independent verification helpers
// ---------------------------------------------------------------------------

/** Split text into lowercase words; no regex quantifiers, linear scan. */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/** Shared terms are trailing-cut stems, so a stored word may extend them. */
function textContainsTerm(text: string, term: string): boolean {
  const needle = term.toLowerCase();
  if (needle.length === 0) return false;
  return wordsOf(text).some((word) => word.startsWith(needle));
}

interface MemberVerification {
  namespace: string;
  path: string;
  found: boolean;
  termsVerified: string[];
  termsMissing: string[];
  detail: string;
}

/** The memory id is the file name without its .md extension. */
function memoryIdFromMemberPath(memberPath: string): string {
  const base = memberPath.split("/").pop() ?? memberPath;
  return base.endsWith(".md") ? base.slice(0, -".md".length) : base;
}

/**
 * Resolve a member path to a file inside the staging store. Search backends
 * report absolute paths; the containment check proves the memory really
 * lives in the staged store instead of trusting the string.
 */
function memberFileInStore(memoryDir: string, member: WatercoolerMember): string | null {
  const storeDir = path.resolve(memoryDir);
  const candidate = path.isAbsolute(member.path) ? member.path : path.join(storeDir, member.path);
  const resolved = path.resolve(candidate);
  return resolved.startsWith(storeDir + path.sep) ? resolved : null;
}

/**
 * Verify one discovery member where the discovery claimed it: the
 * namespace-scoped memory GET answers 200 only when the id lives in THAT
 * namespace's store, and returns the full content (browse previews and
 * snippets truncate, which can hide terms).
 */
async function verifyMember(
  baseUrl: string,
  token: string,
  staging: StagingServer | null,
  member: WatercoolerMember,
  sharedTerms: readonly string[]
): Promise<MemberVerification> {
  const memoryId = memoryIdFromMemberPath(member.path);
  const query = `/engram/v1/memories/${encodeURIComponent(memoryId)}?namespace=${encodeURIComponent(member.namespace)}`;
  let fetched: z.infer<typeof memoryGetResponseSchema> | null = null;
  let fetchError = "";
  try {
    const response = await callEndpoint(memoryGetResponseSchema, baseUrl, token, "GET", query);
    fetched = response.data;
    if (fetched === null) fetchError = "unexpected response shape";
  } catch (error) {
    fetchError = error instanceof Error ? redactHome(error.message) : String(error);
  }

  // Local extra: the file containment check proves the memory really lives
  // inside the staged memory dir instead of trusting the reported path.
  let fileInStore = true;
  let fileDetail = "";
  if (staging !== null) {
    const absolute = memberFileInStore(staging.memoryDir, member);
    fileInStore = absolute !== null && existsSync(absolute);
    fileDetail =
      absolute === null ? "member path escaped the staging store" : "memory file not found in the staged store";
  }

  const content = fetched?.memory?.content ?? "";
  const termsVerified = sharedTerms.filter((term) => textContainsTerm(content, term));
  const termsMissing = sharedTerms.filter((term) => !termsVerified.includes(term));
  const found = fetched?.found === true && fileInStore;
  const detail =
    fetched?.found !== true
      ? `the reported namespace has no such memory${fetchError.length > 0 ? ` (${fetchError})` : ""}`
      : !fileInStore
        ? fileDetail
        : `terms ${termsVerified.length}/${sharedTerms.length} present in the full stored content`;
  return {
    namespace: member.namespace,
    path: member.path,
    found,
    termsVerified,
    termsMissing,
    detail,
  };
}

// ---------------------------------------------------------------------------
// Checks + report
// ---------------------------------------------------------------------------

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

function redactHome(value: string): string {
  const home = homedir();
  if (!home || home === path.sep) return value;
  if (value === home) return "~";
  if (value.startsWith(home + path.sep)) return `~${value.slice(home.length)}`;
  return value.split(home).join("~");
}

class CheckLog {
  readonly entries: Check[] = [];

  record(name: string, passed: boolean, detail: string): boolean {
    // Redact once, at storage: the console line and the JSON report then
    // carry the same home-path-free detail.
    const safeDetail = redactHome(detail);
    this.entries.push({ name, passed, detail: safeDetail });
    console.log(`${passed ? "PASS" : "FAIL"}  ${name} — ${safeDetail}`);
    return passed;
  }
}

async function main(): Promise<number> {
  const { options, token: cliToken } = parseArgs(process.argv.slice(2));
  const log = new CheckLog();
  const externalUrl = options.url;
  const external = externalUrl !== undefined;
  let staging: StagingServer | null = null;
  let stagingRoot: string | null = null;

  try {
    let repos: SeededRepo[] = [];
    let baseUrl: string;
    let token: string;

    if (external) {
      baseUrl = externalUrl;
      token = cliToken ?? "";
      log.record("external-staging-target", true, `verifying the deployed staging at ${baseUrl} (seeding skipped)`);
    } else {
      try {
        stagingRoot = await mkdtemp(path.join(tmpdir(), "remnic-watercooler-staging-"));
        repos = await seedRepos(stagingRoot, repoPlan(options.repos));
        staging = await provisionStagingServer(stagingRoot, repos);
      } catch (error) {
        // Config/spawn failures can echo env-derived values (CodeQL flags
        // clear-text logging of them), so the console gets a static line
        // plus the error class name, which carries no values.
        const kind = error instanceof TypeError ? "TypeError"
          : error instanceof Error ? "Error" : "unknown";
        console.error(`staging provisioning failed (${kind})`);
        throw new Error(`staging provisioning failed (${kind})`);
      }
      baseUrl = staging.baseUrl;
      token = staging.token;
      log.record(
        "staging-provisioned",
        true,
        `staging server on an ephemeral loopback port with ${repos.length} seeded git repos: ${repos.map((repo) => `${repo.slug} → ${repo.namespace}`).join(", ")}`
      );
    }

    if (staging) {
      // Seed before any recall so the discovery reads a store that holds the
      // pattern: two memories per repo through the real write endpoint.
      let allStored = true;
      for (const repo of repos) {
        for (const content of [repo.sharedTopicMemory, SEED_UNIQUE_TOPIC_TEMPLATE.replaceAll("{slug}", repo.slug)]) {
          const write = await callEndpoint(memoryWriteResponseSchema, baseUrl, token, "POST", "/engram/v1/memories", {
            content,
            category: "fact",
            namespace: repo.namespace,
            tags: ["staging-seed", repo.slug],
          });
          const writeOk = write.data?.accepted === true && write.data.status === "stored";
          const memoryId = write.data?.memoryId;
          if ((write.status !== 200 && write.status !== 201) || !writeOk || !memoryId) {
            allStored = false;
            console.log(`      seed ${repo.namespace}: ${write.status} ${write.raw.slice(0, 200)}`);
          } else {
            repo.memoryIds.push(memoryId);
          }
        }
      }
      log.record(
        "seeded-repos-stored",
        repos.length >= MIN_SEED_REPOS && repos.every((repo) => repo.memoryIds.length === 2) && allStored,
        `${repos.length} git repos seeded with 2 memories each through POST /engram/v1/memories`
      );
      // The same boot-time corpus sync the standalone server runs: without it
      // the search backend (and therefore the watercooler) sees an empty index.
      const synced = await staging.orchestrator.startupSearchSync(new AbortController().signal);
      log.record(
        "search-index-warmed",
        synced === true,
        synced ? "staging search index synced after seeding" : "the staging corpus sync did not complete"
      );
    }

    const homeRepo = repos[0];
    const homeNamespace = external ? options.homeNamespace : homeRepo?.namespace;
    const recallBody: RecallRequestBody = {
      query: options.query,
      topK: 5,
      sessionKey: "staging-watercooler-verify",
    };
    if (external && homeNamespace) recallBody.namespace = homeNamespace;
    if (!external && homeRepo) recallBody.cwd = homeRepo.dir;

    // Warm-up plus the gating contract: without the flag, no field at all.
    const plain = await callEndpoint(recallResponseSchema, baseUrl, token, "POST", "/engram/v1/recall", recallBody);
    if (plain.status !== 200) {
      log.record("recall-endpoint-reachable", false, `POST /engram/v1/recall answered ${plain.status}`);
    } else {
      log.record(
        "no-flag-no-field",
        plain.data !== null && plain.data.watercooler === undefined,
        "the same recall without watercooler:true carries no watercooler field"
      );
    }

    const cooled = await callEndpoint(recallResponseSchema, baseUrl, token, "POST", "/engram/v1/recall", {
      ...recallBody,
      watercooler: true,
    });
    const discovery = cooled.status === 200 && cooled.data !== null ? (cooled.data.watercooler ?? null) : null;

    if (cooled.status !== 200 || !discovery) {
      log.record(
        "watercooler-recall-ok",
        false,
        `watercooler recall answered ${cooled.status} ${cooled.raw.slice(0, 300)}`
      );
    } else {
      log.record(
        "watercooler-recall-ok",
        discovery.unavailable === undefined,
        discovery.unavailable
          ? `the mode refused to run: ${discovery.unavailable}`
          : `${discovery.patterns.length} pattern(s), projectsSeen ${discovery.projectsSeen}, inventoryComplete ${discovery.inventoryComplete}`
      );

      const latencyMs = cooled.elapsedMs;
      log.record(
        "latency-under-budget",
        latencyMs < options.latencyBudgetMs,
        `round trip ${latencyMs.toFixed(0)} ms against ${options.latencyBudgetMs} ms budget (server latencyMs ${cooled.data?.latencyMs !== undefined ? String(cooled.data.latencyMs) : "?"})`
      );

      // Pattern projects are project keys, and member namespaces are keyed
      // with the server's own watercoolerProjectKey rule (principal/team
      // prefixes and the -branch- suffix both strip). A home namespace that
      // maps to no project key cannot anchor the exclusion, so the check
      // refuses instead of comparing against nothing.
      const homeProjectKey = watercoolerProjectKey(homeNamespace ?? "");
      const adjacent = homeProjectKey
        ? discovery.patterns.filter(
            (pattern) =>
              pattern.projects.length > 0 &&
              pattern.members.length > 0 &&
              pattern.projects.some((project) => project !== homeProjectKey) &&
              pattern.members.every((member) => watercoolerProjectKey(member.namespace) !== homeProjectKey)
          )
        : [];
      if (!homeProjectKey) {
        log.record(
          "adjacent-repo-discovery",
          false,
          "the home namespace does not map to a project key under the server's rule; cannot tell home from adjacent"
        );
      } else {
        log.record(
          "adjacent-repo-discovery",
          adjacent.length > 0,
          adjacent.length > 0
            ? `${adjacent.length} pattern(s) span repos other than the home repo (${adjacent[0].projects.join(", ")})`
            : `no pattern crossed the home repo boundary; projects seen: ${discovery.patterns.map((pattern) => pattern.projects.join("+")).join("; ") || "none"}`
        );
      }

      if (discovery.unavailable === undefined) {
        log.record(
          "projects-seen",
          discovery.projectsSeen >= 2,
          `projectsSeen ${discovery.projectsSeen} (adjacent repos that answered the all-readable search)`
        );
      }

      // Every reported pattern's members are verified, each with its own
      // pattern's sharedTerms — not only the best adjacent one.
      const verifications: MemberVerification[] = [];
      for (const pattern of discovery.patterns) {
        for (const member of pattern.members) {
          const verdict = await verifyMember(baseUrl, token, staging, member, pattern.sharedTerms);
          verifications.push(verdict);
          console.log(`      member ${verdict.namespace}/${redactHome(verdict.path)}: ${verdict.detail}`);
        }
      }
      // sharedTerms are group-wide, so a member need not hold every one of
      // them; the watercooler's own bar is 3 shared terms per member.
      const allVerified = verifications.length > 0 && verifications.every((verdict) => verdict.found);
      const termsVerified =
        verifications.length > 0 &&
        verifications.every(
          (verdict) => verdict.termsVerified.length >= MIN_SHARED_TERMS || verdict.termsMissing.length === 0
        );
      log.record(
        "discovery-verified",
        adjacent.length > 0 && allVerified && termsVerified,
        `${verifications.filter((verdict) => verdict.found).length}/${verifications.length} members verified where the discovery claimed them (namespace-scoped memory GET${staging ? " + staged store" : ""}); shared terms per member: ${verifications.map((verdict) => verdict.termsVerified.length).join(", ")}`
      );
    }

    const failed = log.entries.filter((entry) => !entry.passed);
    const passedAll = failed.length === 0;
    console.log("");
    console.log(
      passedAll
        ? `✅ staging verification passed: ${log.entries.length}/${log.entries.length} checks — fuzzy cross-repo watercooler verified from ${repos.length || "N"} seeded repo(s)`
        : `❌ staging verification failed: ${failed.length}/${log.entries.length} checks failed: ${failed.map((entry) => entry.name).join(", ")}`
    );

    if (options.report) {
      const report = {
        goal: "G27 fuzzy watercooler staging verification",
        mode: external ? "external-staging" : "local-staging",
        target: baseUrl,
        latencyBudgetMs: options.latencyBudgetMs,
        seededRepos: repos.map((repo) => ({
          slug: repo.slug,
          origin: repo.origin,
          namespace: repo.namespace,
          memoryIds: repo.memoryIds,
        })),
        checks: log.entries,
        passed: passedAll,
        recordedAt: new Date().toISOString(),
      };
      await writeFile(options.report, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`report written to ${redactHome(options.report)}`);
    }

    return passedAll ? 0 : 1;
  } finally {
    if (staging) {
      await staging.server.stop();
      await staging.orchestrator.destroy();
    }
    if (stagingRoot && !options.keep) {
      await rm(stagingRoot, { recursive: true, force: true });
    } else if (stagingRoot) {
      console.log(`staging kept at ${redactHome(stagingRoot)}`);
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    // Errors that can embed env-derived values arrive pre-wrapped with a
    // static message, so printing the message here stays clear of secrets.
    const kind = error instanceof TypeError ? "TypeError"
      : error instanceof Error ? "Error" : "unknown error";
    console.error(`staging verification crashed (${kind})`);
    process.exitCode = 1;
  });
