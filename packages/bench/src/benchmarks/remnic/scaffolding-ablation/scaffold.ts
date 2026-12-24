import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import os from "node:os";
import path from "node:path";
import { EngramAccessHttpServer, EngramAccessService, Orchestrator, parseConfig } from "@remnic/core";
import { rebuildMemoryProjection } from "@remnic/core/maintenance/rebuild-memory-projection.js";
import { composeMemoryEnvelope } from "@remnic/core/write-envelope";
import { z } from "zod";
import type { ComponentId } from "./arms.js";
import { RECALL_KS } from "./retrieval.js";
import type { AblationFixture, AblationTask } from "./tasks.js";

export interface ScaffoldBlock {
  /** What the component would put in the prompt. Empty when it has nothing to say about the task. */
  text: string;
  /** Null when the component was not called for the task. */
  latencyMs: number | null;
  /** Memory IDs in the order recall returned them, and the one that answers the task. Only for tasks with a stored fact. */
  retrieval?: { ids: string[]; wanted: string };
}
export type TaskScaffold = Record<ComponentId, ScaffoldBlock>;

type CodegraphRequest = Parameters<EngramAccessService["codegraphTool"]>[0];

const recallResponse = z.object({ context: z.string(), memoryIds: z.array(z.string()) });
const PROJECT = "scaffolding-ablation";
const SESSION = "scaffolding-ablation";
const TOP_K = Math.max(...RECALL_KS);

/**
 * Core loads the optional engine from its own location, where a workspace checkout
 * has no link to it. This hook only supplies the location of the real package that
 * bench already depends on, and only after normal resolution fails.
 */
function makeCodingGraphResolvable(): void {
  const hook = `
    let url;
    export function initialize(data) { url = data.url; }
    export async function resolve(specifier, context, next) {
      try { return await next(specifier, context); } catch (error) {
        if (specifier !== "@remnic/coding-graph") throw error;
        // Not short-circuited: tsx has to see the URL too, or older Node cannot load the .ts source.
        return next(url, context);
      }
    }`;
  register(`data:text/javascript,${encodeURIComponent(hook)}`, {
    data: { url: import.meta.resolve("@remnic/coding-graph") },
  });
}

async function writeRepository(repoRoot: string, files: ReadonlyMap<string, string>): Promise<void> {
  for (const [file, body] of files) {
    const target = path.join(repoRoot, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  // Ignore the caller's git config, hooks and GIT_DIR so the fixture is the same everywhere.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      env: { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "pipe",
    });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=bench", "-c", "user.email=bench@example.com", "commit", "-qm", "fixture");
}

/**
 * Runs real Remnic recall (over HTTP, as hosts do) and the real codegraph tools for
 * every task. Each block is collected once and reused by every arm and trial, so arms
 * differ only in which blocks they include.
 */
export async function collectScaffolds(fixture: AblationFixture): Promise<Map<string, TaskScaffold>> {
  makeCodingGraphResolvable();
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-ablation-"));
  const repoRoot = path.join(root, "repo");
  const memoryDir = path.join(root, "memory");
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: path.join(root, "workspace"),
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    namespacesEnabled: false,
    codingKnowledge: { enabled: true, codegraphTools: true },
  }));
  const service = new EngramAccessService(orchestrator);
  // Random per run: any local process can reach the listener, and this token grants full operator access.
  const authToken = randomUUID();
  const server = new EngramAccessHttpServer({ service, port: 0, authToken, adminConsoleEnabled: false });

  try {
    await writeRepository(repoRoot, fixture.files);
    await orchestrator.initialize();
    await orchestrator.deferredReady;
    const memoryIds = new Map<string, string>();
    for (const fact of fixture.facts) {
      const { id } = await orchestrator.storage.writeSealedMemory(
        composeMemoryEnvelope({ content: fact, category: "fact" }, { source: "runbook" }),
      );
      memoryIds.set(fact, id);
    }
    await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
    orchestrator.setCodingContextForSession(SESSION, {
      projectId: PROJECT,
      branch: "main",
      rootPath: repoRoot,
      defaultBranch: "main",
    });
    const { port } = await server.start();

    const recall = async ({ question: query, fact }: AblationTask): Promise<Omit<ScaffoldBlock, "latencyMs">> => {
      const response = await fetch(`http://127.0.0.1:${port}/engram/v1/recall`, {
        method: "POST",
        headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
        body: JSON.stringify({ query, mode: "full", namespace: "default", topK: TOP_K, disclosure: "section" }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`memory_recall failed: HTTP ${response.status}`);
      const { context: text, memoryIds: ids } = recallResponse.parse(await response.json());
      const wanted = fact === undefined ? undefined : memoryIds.get(fact);
      return wanted === undefined ? { text } : { text, retrieval: { ids, wanted } };
    };
    const codegraph = async (request: CodegraphRequest): Promise<Omit<ScaffoldBlock, "latencyMs">> => {
      const response = await service.codegraphTool({ ...request, repoRoot, sessionKey: SESSION });
      if (!response.ok) throw new Error(`codegraph_${request.tool} failed: ${response.code}: ${response.message}`);
      return { text: JSON.stringify(response.result) };
    };
    const timed = async (call: () => Promise<Omit<ScaffoldBlock, "latencyMs">>): Promise<ScaffoldBlock> => {
      const started = performance.now();
      const output = await call();
      return { ...output, latencyMs: performance.now() - started };
    };
    const collect = async (task: AblationTask): Promise<TaskScaffold> => {
      const { symbol } = task;
      const aboutSymbol = (request: (name: string) => CodegraphRequest) =>
        symbol === undefined ? { text: "", latencyMs: null } : timed(() => codegraph(request(symbol)));
      return {
        memory_recall: await timed(() => recall(task)),
        codegraph_search_graph: await aboutSymbol((name) => ({ tool: "search_graph", query: name, limit: 5 })),
        codegraph_trace_path: await aboutSymbol((name) => ({ tool: "trace_path", start: name, direction: "inbound", depth: 2 })),
        codegraph_get_snippet: await aboutSymbol((name) => ({ tool: "get_snippet", qualifiedName: name })),
        codegraph_get_architecture: await timed(() => codegraph({ tool: "get_architecture" })),
      };
    };

    await codegraph({ tool: "index", mode: "full" });
    // Discard one pass per suite so first-call warm-up is not charged to whichever task runs first.
    // Reworded, because recall answers a query it has already seen several times faster.
    for (const suite of new Set(fixture.tasks.map((task) => task.suite))) {
      const first = fixture.tasks.find((task) => task.suite === suite);
      if (first) await collect({ ...first, question: `Warm-up. ${first.question}` });
    }
    const scaffolds = new Map<string, TaskScaffold>();
    for (const task of fixture.tasks) scaffolds.set(task.id, await collect(task));
    return scaffolds;
  } finally {
    try {
      await server.stop();
      // Closes the graph database, which core keeps open for the life of the process.
      await service.codegraphTool({ tool: "delete_project", project: PROJECT, confirm: true });
      await orchestrator.destroy();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
