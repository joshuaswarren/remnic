import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EngramAccessHttpServer, Orchestrator } from "@remnic/core";
import { parseCliArgs } from "./args.js";
import { ARMS } from "./arms.js";
import type { AblationReport } from "./report.js";
import { collectScaffolds } from "./scaffold.js";
import { buildFixture } from "./tasks.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const cwd = path.resolve(here, "../../../../../..");
const cli = ["--conditions=remnic-source", "--import", "tsx", path.join(here, "cli.ts")];

function runCli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [...cli, ...args], { cwd, encoding: "utf8", timeout: 120_000, env });
}

test("dry run delivers the answers through real recall and codegraph without a model", () => {
  const result = runCli(["--dry-run", "--tasks-per-suite", "2"]);
  assert.equal(result.status, 0, result.stderr);
  // SAFETY: the CLI prints exactly one AblationReport, and the assertions below check the fields used.
  const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{"))) as AblationReport;
  assert.equal(report.mode, "dry-run");
  assert.equal(report.plannedModelCalls, 8 * ARMS.length);
  assert.equal(report.modelCalls, 0);
  // Every task asks recall, but only the memory tasks have something stored about them.
  assert.equal(report.components.memory_recall.calls, 8);
  assert.equal(report.components.memory_recall.callsWithOutput, 2);
  assert.equal(report.components.codegraph_trace_path.calls, 4);
  assert.equal(report.vsZero, null);
  assert.equal(report.recommendations, null);

  const delivered = (arm: string, suite: string) =>
    report.delivery.find((row) => row.arm === arm && row.suite === suite)?.answerInContext;
  assert.equal(delivered("zero", "memory"), 0);
  assert.equal(delivered("memory", "memory"), 1);
  assert.equal(delivered("codegraph", "memory"), 0);
  assert.equal(delivered("codegraph", "code-unseen"), 1);
  assert.equal(delivered("full-minus-codegraph_trace_path", "code-unseen"), 0);
  assert.ok(report.delivery.filter(({ arm }) => arm === "zero").every(({ estimatedTokens }) => estimatedTokens === 0));
});

test("a bad flag exits 2 with usage and no report", () => {
  const result = runCli(["--dry-runn"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Usage: npm run bench:scaffolding-ablation/);
});

test("a run that fails leaves no report file behind, and never touches an existing one", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-ablation-cli-"));
  try {
    const out = path.join(dir, "report.json");
    // Collecting the scaffolds needs git, so a PATH without it makes the run fail after the file was opened.
    const failed = runCli(["--dry-run", "--tasks-per-suite", "1", "--out", out], { ...process.env, PATH: dir });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /git/);
    assert.equal(existsSync(out), false);

    const args = ["--dry-run", "--tasks-per-suite", "1", "--out", out];
    assert.equal(runCli(args).status, 0);
    assert.equal(existsSync(out), true);
    const again = runCli(args);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /EEXIST/);
    assert.equal(existsSync(out), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the temporary store is removed even when another cleanup step fails", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-ablation-cleanup-"));
  const previous = process.env.TMPDIR;
  const destroy = Orchestrator.prototype.destroy;
  t.mock.method(Orchestrator.prototype, "destroy", async function (this: Orchestrator) {
    await destroy.call(this);
    throw new Error("destroy failed");
  });
  process.env.TMPDIR = dir;
  try {
    await assert.rejects(collectScaffolds(buildFixture(1, 1)), /destroy failed/);
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("remnic-ablation-")), []);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing early teardown step does not skip orchestrator.destroy", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-ablation-cleanup-"));
  const previous = process.env.TMPDIR;
  const stop = EngramAccessHttpServer.prototype.stop;
  const destroy = Orchestrator.prototype.destroy;
  let destroyCalls = 0;
  t.mock.method(EngramAccessHttpServer.prototype, "stop", async function (this: EngramAccessHttpServer) {
    await stop.call(this);
    throw new Error("stop failed");
  });
  t.mock.method(Orchestrator.prototype, "destroy", async function (this: Orchestrator) {
    destroyCalls += 1;
    await destroy.call(this);
  });
  process.env.TMPDIR = dir;
  try {
    await assert.rejects(collectScaffolds(buildFixture(1, 1)), /stop failed/);
    assert.equal(destroyCalls, 1, "destroy still ran after stop failed");
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("remnic-ablation-")), []);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reply that never ends costs one block, and the command still reports and exits", { timeout: 120_000 }, async (t) => {
  let calls = 0;
  // A stand-in for a model endpoint. Its third reply starts and never ends.
  const server = createServer((request, response) => {
    request.resume();
    calls += 1;
    response.writeHead(200, { "content-type": "application/json" });
    if (calls === 3) {
      response.write(" ");
      return;
    }
    response.end(JSON.stringify({
      model: "stub",
      choices: [{ message: { content: "ANSWER: unknown" } }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // SAFETY: a server listening on a TCP port reports an AddressInfo, not a pipe name.
  const { port } = server.address() as AddressInfo;
  const child = spawn(process.execPath, [
    ...cli, "--provider", "local-llm", "--model", "stub", "--base-url", `http://127.0.0.1:${port}/v1`,
    "--tasks-per-suite", "1", "--call-timeout-s", "5",
  ], { cwd, stdio: ["ignore", "pipe", "ignore"] });
  try {
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    // With the signal, a test timeout ends the wait and reaches the cleanup below.
    const [code] = await once(child, "close", { signal: t.signal });
    assert.equal(code, 1);
    // SAFETY: the CLI prints exactly one AblationReport, and the assertions below check the fields used.
    const report = JSON.parse(stdout.slice(stdout.indexOf("{"))) as AblationReport;
    assert.equal(report.excluded.length, 1);
    assert.match(report.excluded[0].reason, /timed out after 5000ms/);
    assert.equal(report.plannedModelCalls, 4 * ARMS.length);
    assert.equal(report.modelCalls, 3 * ARMS.length + 3);
    assert.equal(calls, report.modelCalls);
  } finally {
    child.kill();
    server.closeAllConnections();
    server.close();
  }
});

test("arguments are rejected rather than defaulted", () => {
  const cases: [string[], RegExp][] = [
    [[], /--provider must be one of/],
    [["--provider", "nope", "--model", "m"], /--provider must be one of/],
    [["--provider", "openai"], /--model is required/],
    [["--provider", "local-llm", "--model", "m"], /--base-url is required/],
    [["--dry-run", "--model", "m"], /cannot be combined/],
    [["--dry-run", "--provider", "", "--model", "m"], /cannot be combined/],
    [["--dry-run", "--call-timeout-s", "0"], /--call-timeout-s must be an integer/],
    [["--dry-run", "--trials", "0"], /--trials must be an integer/],
    [["--dry-run", "--tasks-per-suite", "2.5"], /--tasks-per-suite must be an integer/],
    [["--dry-run", "--tasks-per-suite", "41"], /--tasks-per-suite must be an integer/],
    [["--dry-run", "--seed", ""], /--seed must be an integer/],
    [["--dry-run", "--margin", "1"], /--margin must be a number/],
    [["--dry-run", "--out", " "], /--out needs a file path/],
    [["--dry-run", "extra"], /extra/],
    [["--dry-run", "--out"], /--out/],
  ];
  for (const [argv, message] of cases) assert.throws(() => parseCliArgs(argv, {}), message, argv.join(" "));
});

test("a live run takes its key from the provider's own environment variable", () => {
  const env = { OPENAI_API_KEY: "openai-key", ANTHROPIC_API_KEY: "anthropic-key" };
  assert.deepEqual(parseCliArgs(["--provider", "anthropic", "--model", "m", "--trials", "3"], env), {
    tasksPerSuite: 8, trials: 3, seed: 1, margin: 0.1, callTimeoutMs: 600_000, out: undefined,
    provider: { provider: "anthropic", model: "m", baseUrl: undefined, apiKey: "anthropic-key" },
  });
  assert.equal(parseCliArgs(["--help"], {}), null);
});

test("the fixture is reproducible and every answer is unambiguous", () => {
  assert.deepEqual(buildFixture(40, 7), buildFixture(40, 7));
  assert.notDeepEqual(buildFixture(4, 7).tasks, buildFixture(4, 8).tasks);
  const { tasks, files } = buildFixture(40, 7);
  assert.equal(new Set(tasks.map(({ question }) => question)).size, 160);
  for (const { symbol, gold } of tasks.filter((task) => task.symbol)) {
    const callers = [...files.values()].filter((body) => body.includes(`return ${symbol}(`));
    assert.equal(callers.length, 1);
    assert.ok(callers[0].includes(`function ${gold}(input: number): number {\n  return ${symbol}(`));
  }
});
