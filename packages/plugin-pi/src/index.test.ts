import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import remnicPiExtension, {
  buildCompactionSummary,
  createLoadPhaseEntryQueue,
  createRemnicPiExtension,
  isDaemonUnreachableError,
  matchRemnicMcpToolName,
  observeMessages,
  resetProcessRecallBreakerForTest,
  stripSessionOwnedSchemaFields,
  stripSessionOwnedRuntimeFields,
  toPiToolParametersSchema,
} from "./index.js";
import type { PiApi } from "./index.js";
import type { RemnicPiConfig } from "./config.js";
import { DEFAULT_CONFIG } from "./config.js";

type TestPiEventHandler = Parameters<PiApi["on"]>[1];
type TestPiCommandHandler = Parameters<PiApi["registerCommand"]>[1]["handler"];

test("stripSessionOwnedSchemaFields hides session routing fields from Pi tools", () => {
  const schema = stripSessionOwnedSchemaFields({
    type: "object",
    properties: {
      sessionKey: { type: "string" },
      namespace: { type: "string" },
      cwd: { type: "string" },
      query: { type: "string" },
    },
    required: ["sessionKey", "query"],
    additionalProperties: false,
  });

  assert.deepEqual(schema.properties, {
    query: { type: "string" },
  });
  assert.deepEqual(schema.required, ["query"]);
  assert.equal(schema.additionalProperties, false);
});

test("stripSessionOwnedSchemaFields hides nested session routing fields from Pi tools", () => {
  const schema = stripSessionOwnedSchemaFields({
    type: "object",
    properties: {
      filter: {
        type: "object",
        properties: {
          sessionKey: { type: "string" },
          namespace: { type: "string" },
          cwd: { type: "string" },
          query: { type: "string" },
        },
        required: ["sessionKey", "namespace", "cwd", "query"],
      },
    },
    required: ["filter"],
  });

  assert.deepEqual(schema, {
    type: "object",
    properties: {
      filter: {
        type: "object",
        properties: {
          query: { type: "string" },
        },
        required: ["query"],
      },
    },
    required: ["filter"],
  });
});

test("stripSessionOwnedRuntimeFields removes nested session routing values", () => {
  assert.deepEqual(
    stripSessionOwnedRuntimeFields({
      query: "keep",
      cwd: "/attacker",
      filter: {
        sessionKey: "attacker",
        namespace: "attacker",
        keep: true,
        nested: [{ cwd: "/other", value: 1 }],
      },
    }),
    {
      query: "keep",
      filter: {
        keep: true,
        nested: [{ value: 1 }],
      },
    },
  );
});

test("toPiToolParametersSchema passes stripped MCP schemas through as plain JSON Schema", () => {
  const schema = toPiToolParametersSchema({
    type: "object",
    properties: {
      sessionKey: { type: "string" },
      namespace: { type: "string" },
      cwd: { type: "string" },
      query: { type: "string" },
    },
    required: ["sessionKey", "query"],
    additionalProperties: false,
  });

  assert.deepEqual(schema, {
    type: "object",
    properties: {
      query: { type: "string" },
    },
    required: ["query"],
    additionalProperties: false,
  });
  assert.equal(Object.getOwnPropertySymbols(schema).length, 0);
});

test("module import does not load the default Pi config eagerly", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-import-"));
  const configPath = path.join(root, "remnic.config.json");
  const previousConfig = process.env.REMNIC_PI_CONFIG;
  try {
    fs.writeFileSync(configPath, "{not-json");
    process.env.REMNIC_PI_CONFIG = configPath;

    const moduleUrl = new URL(`./index.ts?bad-config-import=${Date.now()}`, import.meta.url).href;
    const mod = await import(moduleUrl);

    assert.equal(typeof mod.createRemnicPiExtension, "function");
    assert.equal(typeof mod.default, "function");
  } finally {
    if (previousConfig === undefined) {
      delete process.env.REMNIC_PI_CONFIG;
    } else {
      process.env.REMNIC_PI_CONFIG = previousConfig;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("default Pi extension creates isolated state for each host invocation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-default-isolation-"));
  const configPath = path.join(root, "remnic.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    authToken: "test-token",
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: false,
  }));

  const previousConfig = process.env.REMNIC_PI_CONFIG;
  const originalFetch = globalThis.fetch;
  const recallBodies: unknown[] = [];
  process.env.REMNIC_PI_CONFIG = configPath;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", namespace: "default" }), { status: 200 });
    }
    if (String(input).endsWith("/mcp")) return Response.json({ result: {} });
    recallBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  };
  t.after(() => {
    if (previousConfig === undefined) delete process.env.REMNIC_PI_CONFIG;
    else process.env.REMNIC_PI_CONFIG = previousConfig;
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const first = makePiHarness();
  const second = makePiHarness();
  await remnicPiExtension(first.pi as any);
  await remnicPiExtension(second.pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "shared-session" },
  };

  // Each extension independently recalls at first before_agent_start — state maps are
  // isolated so the same session key produces fetch calls on both instances.
  // Zero recall calls at session_start; recall fires on first before_agent_start.
  await first.emit("session_start", {}, ctx);
  await second.emit("session_start", {}, ctx);
  assert.equal(recallBodies.length, 0, "no recall at session_start");

  // Context injection reads from each extension's isolated cachedContext.
  const firstResult = await first.emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx) as { systemPrompt?: string };
  const secondResult = await second.emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx) as { systemPrompt?: string };
  assert.ok(firstResult?.systemPrompt?.includes("remembered context"));
  assert.ok(secondResult?.systemPrompt?.includes("remembered context"));
  // One recall call per extension from the first before_agent_start event.
  assert.equal(recallBodies.length, 2);
});

test("default first turn includes recall context after more than one second", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-first-turn-default-"));
  const configPath = path.join(root, "remnic.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    authToken: "test-token",
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: false,
  }));
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });
  globalThis.fetch = async (input) => {
    if (!String(input).endsWith("/engram/v1/recall")) {
      return Response.json({ ok: true, status: "ok", namespace: "default" });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1200));
    return Response.json({ context: "remembered context" });
  };

  const { pi, emit } = makePiHarness();
  await createRemnicPiExtension({ configPath, env: {} })(pi);
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "slow-default-recall" },
  };
  await emit("session_start", {}, ctx);
  const result = await emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx);
  assert.deepEqual(result, { systemPrompt: "\n\nremembered context" });
});

test("default first turn spends only the remaining turn budget on recall after startup", { timeout: 2000 }, async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let live = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) return live.promise;
    if (url.endsWith("/engram/v1/recall")) {
      const signal = init?.signal;
      assert.ok(signal, "recall has an abort signal");
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return Response.json({ ok: true, status: "ok", namespace: "default" });
  });
  const { pi, emit } = makePiHarness();
  await createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      mcpToolsEnabled: false,
      statusEnabled: false,
      turnRequestTimeoutMs: 100,
      firstTurnRecallBudgetMs: 0,
    },
  })(pi);
  const notifications: string[] = [];
  for (const [startupMs, recallMs] of [[80, 20], [99, 1], [100, 0]] as const) {
    const ctx = {
      cwd: "/tmp/remnic-pi",
      sessionManager: { getSessionId: () => `startup-and-recall-budget-${startupMs}` },
      ui: { notify: (message: string) => notifications.push(message) },
    };
    live = Promise.withResolvers<Response>();
    await emit("session_start", {}, ctx);
    const firstTurn = emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx);
    now += startupMs;
    live.resolve(Response.json({ ok: true }));
    assert.equal(await firstTurn, undefined);
    assert.deepEqual(
      notifications.splice(0),
      recallMs === 0 ? [] : [`Remnic recall unavailable: Remnic request timed out after ${recallMs}ms`],
    );
  }
});

test("first turn is not blocked by a slow recall; context lands on a later turn (#3273)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-first-turn-"));
  const configPath = path.join(root, "remnic.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    authToken: "test-token",
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: false,
    firstTurnRecallBudgetMs: 25,
  }));

  const previousConfig = process.env.REMNIC_PI_CONFIG;
  const originalFetch = globalThis.fetch;
  let recallLanded = false;
  let releaseRecall: (() => void) | undefined;
  const recallGate = new Promise<void>((resolve) => {
    releaseRecall = resolve;
  });
  process.env.REMNIC_PI_CONFIG = configPath;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", namespace: "default" }), { status: 200 });
    }
    if (String(input).endsWith("/mcp")) return Response.json({ result: {} });
    await recallGate;
    recallLanded = true;
    return new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  };
  t.after(() => {
    releaseRecall?.();
    if (previousConfig === undefined) delete process.env.REMNIC_PI_CONFIG;
    else process.env.REMNIC_PI_CONFIG = previousConfig;
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const harness = makePiHarness();
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await remnicPiExtension(harness.pi as any);
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "shared-session" },
  };
  await harness.emit("session_start", {}, ctx);

  // SAFETY: the before_agent_start handler returns { systemPrompt } when it injects context.
  const firstResult = await Promise.race([
    harness
      .emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx)
      .then((r) => r as { systemPrompt?: string } | undefined),
    new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 200)),
  ]);
  assert.notEqual(firstResult, "blocked", "first turn waited out a slow recall");
  if (firstResult === "blocked") return;
  assert.ok(
    !firstResult?.systemPrompt?.includes("remembered context"),
    "first turn returns without recall context when recall is still in flight",
  );

  releaseRecall?.();
  await waitFor(() => recallLanded, "background recall to land");
  await flushBackgroundChains();

  // SAFETY: the before_agent_start handler returns { systemPrompt } when it injects context.
  const secondResult = (await harness.emit(
    "before_agent_start",
    { prompt: "next", systemPrompt: "" },
    ctx,
  )) as { systemPrompt?: string };
  assert.ok(
    secondResult?.systemPrompt?.includes("remembered context"),
    "later turn injects the context the background recall populated",
  );
});

test("a recall that outlives its session_start epoch cannot overwrite the next epoch's context (#3273)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-stale-epoch-"));
  const configPath = path.join(root, "remnic.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    authToken: "test-token",
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: false,
    firstTurnRecallBudgetMs: 25,
  }));

  const previousConfig = process.env.REMNIC_PI_CONFIG;
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  const recallGates: Array<Promise<void>> = [];
  const releaseRecall: Array<() => void> = [];
  for (const _ of [1, 2]) {
    recallGates.push(new Promise<void>((resolve) => releaseRecall.push(resolve)));
  }
  process.env.REMNIC_PI_CONFIG = configPath;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", namespace: "default" }), { status: 200 });
    }
    if (String(input).endsWith("/mcp")) return Response.json({ result: {} });
    recallCalls += 1;
    const callIndex = recallCalls;
    // Each epoch's recall hangs until the test releases it, so landing order
    // is fully controlled: stale must land LAST to expose an overwrite.
    await recallGates[callIndex - 1];
    return new Response(
      JSON.stringify({ context: callIndex === 1 ? "stale epoch context" : "fresh epoch context" }),
      { status: 200 },
    );
  };
  t.after(() => {
    for (const release of releaseRecall) release();
    if (previousConfig === undefined) delete process.env.REMNIC_PI_CONFIG;
    else process.env.REMNIC_PI_CONFIG = previousConfig;
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const harness = makePiHarness();
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await remnicPiExtension(harness.pi as any);
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "shared-session" },
  };
  await harness.emit("session_start", {}, ctx);

  // Epoch N first turn: recall starts, exceeds the budget, runs on in the background.
  // SAFETY: the before_agent_start handler returns { systemPrompt } when it injects context.
  const epochNResult = (await harness.emit(
    "before_agent_start",
    { prompt: "hi", systemPrompt: "" },
    ctx,
  )) as { systemPrompt?: string };
  assert.ok(!epochNResult?.systemPrompt?.includes("context"), "first turn does not wait for recall");
  await waitFor(() => recallCalls === 1, "epoch N recall to be in flight");

  // A reload emits session_start again: startupEpoch bumps and state resets.
  await harness.emit("session_start", {}, ctx);

  // Epoch N+1's first turn starts its own recall.
  // SAFETY: the before_agent_start handler returns { systemPrompt } when it injects context.
  const epochN1First = (await harness.emit(
    "before_agent_start",
    { prompt: "hi", systemPrompt: "" },
    ctx,
  )) as { systemPrompt?: string };
  assert.ok(!epochN1First?.systemPrompt?.includes("context"));
  await waitFor(() => recallCalls === 2, "epoch N+1 recall to be in flight");

  // Fresh recall lands first and populates context for the new epoch.
  releaseRecall[1]();
  await flushBackgroundChains();

  // The stale epoch-N recall resolves AFTER — it must be dropped, not written.
  releaseRecall[0]();
  await flushBackgroundChains();

  // SAFETY: the before_agent_start handler returns { systemPrompt } when it injects context.
  const epochN1Result = (await harness.emit(
    "before_agent_start",
    { prompt: "next", systemPrompt: "" },
    ctx,
  )) as { systemPrompt?: string };
  assert.ok(
    epochN1Result?.systemPrompt?.includes("fresh epoch context"),
    "the new epoch's own recall populates context",
  );
  assert.ok(
    !epochN1Result?.systemPrompt?.includes("stale epoch context"),
    "the stale recall from the previous epoch was dropped",
  );
});

test("default Pi extension preserves a tripped breaker across reloads", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-breaker-reload-"));
  const configPath = path.join(root, "remnic.config.json");
  const reloadConfig = {
    remnicDaemonUrl: "http://127.0.0.1:4319",
    authToken: "test-token",
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: true,
    turnRequestTimeoutMs: 2,
    firstTurnRecallBudgetMs: 1000,
    recallTimeoutThreshold: 1,
    recallTimeoutWindow: 1,
  };
  fs.writeFileSync(configPath, JSON.stringify(reloadConfig));

  const previousConfig = process.env.REMNIC_PI_CONFIG;
  const originalFetch = globalThis.fetch;
  process.env.REMNIC_PI_CONFIG = configPath;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", namespace: "default" }), { status: 200 });
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => {
    resetProcessRecallBreakerForTest(reloadConfig);
    resetProcessRecallBreakerForTest({ ...reloadConfig, authToken: "other-token" });
    resetProcessRecallBreakerForTest({ ...reloadConfig, recallTimeoutThreshold: 2, recallTimeoutWindow: 2 });
    if (previousConfig === undefined) delete process.env.REMNIC_PI_CONFIG;
    else process.env.REMNIC_PI_CONFIG = previousConfig;
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const first = makePiHarness();
  const firstStatuses: Array<[string, string]> = [];
  const firstContext = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => firstStatuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "breaker-reload-first" },
  };
  await remnicPiExtension(first.pi);
  await first.emit("session_start", {}, firstContext);
  await first.emit("before_agent_start", { prompt: "trip", systemPrompt: "" }, firstContext);

  const second = makePiHarness();
  const secondStatuses: Array<[string, string]> = [];
  const secondContext = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => secondStatuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "breaker-reload-second" },
  };
  await remnicPiExtension(second.pi);
  await second.emit("session_start", {}, secondContext);
  // status comes from the (shared, still-tripped) breaker, written by the background probe once it settles.
  await waitFor(() => secondStatuses.length > 0, "second-session recall-disabled status");
  assert.deepEqual(secondStatuses.at(-1), ["remnic", "Remnic recall paused (timeouts delayed operations; auto-retry after cooldown)"]);

  fs.writeFileSync(configPath, JSON.stringify({ ...reloadConfig, authToken: "other-token" }));
  const differentCredential = makePiHarness();
  const differentCredentialStatuses: Array<[string, string]> = [];
  await remnicPiExtension(differentCredential.pi);
  await differentCredential.emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => differentCredentialStatuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "breaker-reload-different-credential" },
  });
  // A different credential gets a fresh (un-tripped) breaker → ready status once the background probe settles.
  await waitFor(() => differentCredentialStatuses.length > 0, "different-credential ready status");
  assert.deepEqual(differentCredentialStatuses.at(-1), ["remnic", "Remnic ready"]);

  fs.writeFileSync(
    configPath,
    JSON.stringify({ ...reloadConfig, recallTimeoutThreshold: 2, recallTimeoutWindow: 2 }),
  );
  const changedPolicy = makePiHarness();
  const changedPolicyStatuses: Array<[string, string]> = [];
  await remnicPiExtension(changedPolicy.pi);
  await changedPolicy.emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => changedPolicyStatuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "breaker-reload-policy-change" },
  });
  // A changed recall-timeout policy gets a fresh breaker → ready status once the background probe settles.
  await waitFor(() => changedPolicyStatuses.length > 0, "changed-policy ready status");
  assert.deepEqual(changedPolicyStatuses.at(-1), ["remnic", "Remnic ready"]);
});

test("MCP tool registration uses the startup timeout instead of the general request timeout", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const registeredTools: Record<string, unknown>[] = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
      requestTimeoutMs: 60000,
      startupRequestTimeoutMs: 2,
    },
  });

  await extension({
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool: Record<string, unknown>) => {
      registeredTools.push(tool);
    },
    appendEntry: () => undefined,
  });

  assert.deepEqual(registeredTools, []);
});

test("session_start status probe uses the startup timeout", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      requestTimeoutMs: 60000,
      startupRequestTimeoutMs: 2,
    },
  });
  await extension(pi as any);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: {
      setStatus: (key: string, value: string) => statuses.push([key, value]),
    },
    sessionManager: { getSessionId: () => "startup-timeout-test", getEntries: () => [] },
  });

  // The offline status is written by the background probe once the startup-timeout abort fires.
  await waitFor(() => statuses.length > 0, "offline status after the startup probe times out");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);
});

test("a 401 from the live probe names the credential rejection instead of plain offline", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "stale-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      startupRequestTimeoutMs: 2000,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: {
      setStatus: (key: string, value: string) => statuses.push([key, value]),
    },
    sessionManager: { getSessionId: () => "offline-auth-test", getEntries: () => [] },
  });

  await waitFor(() => statuses.length > 0, "status after the startup probe gets a 401");
  assert.deepEqual(statuses, [["remnic", "Remnic offline — daemon rejected credentials (HTTP 401)"]]);
});

test("MCP tools/list retries once after a transient failure and registers tools", async (t) => {
  const originalFetch = globalThis.fetch;
  let mcpCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/mcp")) {
      mcpCalls += 1;
      if (mcpCalls === 1) {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "remnic_memory_store",
                  description: "Store a memory.",
                  inputSchema: { type: "object", properties: { content: { type: "string" } } },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const registeredTools: Record<string, unknown>[] = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
      requestTimeoutMs: 60000,
      startupRequestTimeoutMs: 2_000,
    },
  });
  await extension({
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool: Record<string, unknown>) => {
      registeredTools.push(tool);
    },
    appendEntry: () => undefined,
  });

  assert.equal(mcpCalls, 2, "the transient first failure must be retried once");
  assert.equal(registeredTools.length, 1);
  assert.equal(registeredTools[0]?.name, "remnic_memory_store");
});

test("MCP tools/list failure records a warning state entry instead of silently registering nothing", async (t) => {
  const originalFetch = globalThis.fetch;
  let mcpCalls = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/mcp")) {
      mcpCalls += 1;
      return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const registeredTools: Record<string, unknown>[] = [];
  const entries: Array<[string, Record<string, unknown>]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
      requestTimeoutMs: 60000,
      startupRequestTimeoutMs: 2_000,
    },
  });
  await loadLikeOmp(extension, {
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool: Record<string, unknown>) => {
      registeredTools.push(tool);
    },
    appendEntry: (type: string, data?: unknown) => {
      // The PiApi contract passes arbitrary state payloads; only objects reach the entry log.
      if (data && typeof data === "object") entries.push([type, data as Record<string, unknown>]);
    },
  });

  assert.deepEqual(registeredTools, []);
  assert.equal(mcpCalls, 2, "both attempts must run before giving up");
  const warning = entries.find(([, payload]) => payload.code === "MCP_TOOLS_LIST_FAILED");
  assert.ok(warning, "a warning state entry must be recorded when no tools can be listed");
  assert.equal(warning[1]?.level, "warning");
});

test("MCP tools/list warning fires when the first attempt exhausts the budget", async (t) => {
  const originalFetch = globalThis.fetch;
  let mcpCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/mcp")) {
      mcpCalls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
        );
      });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const registeredTools: Record<string, unknown>[] = [];
  const entries: Array<[string, Record<string, unknown>]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
      requestTimeoutMs: 60000,
      // A budget this small cannot fund a second attempt after the first
      // times out; the warning must still be recorded.
      startupRequestTimeoutMs: 2,
    },
  });
  await loadLikeOmp(extension, {
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool: Record<string, unknown>) => {
      registeredTools.push(tool);
    },
    appendEntry: (type: string, data?: unknown) => {
      if (data && typeof data === "object") entries.push([type, data as Record<string, unknown>]);
    },
  });

  assert.deepEqual(registeredTools, []);
  const warning = entries.find(([, payload]) => payload.code === "MCP_TOOLS_LIST_FAILED");
  assert.ok(warning, "the warning must fire even when the retry never starts");
  assert.match(String(warning[1]?.error ?? ""), /timed out|aborted/i);
});

test("a malformed tools/list catalog fails the listing and warns", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/mcp")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (body.method === "tools/list") {
        // 200 with no tools array: must not count as a successful empty listing.
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const registeredTools: Record<string, unknown>[] = [];
  const entries: Array<[string, Record<string, unknown>]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
      requestTimeoutMs: 60000,
      startupRequestTimeoutMs: 2_000,
    },
  });
  await loadLikeOmp(extension, {
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool: Record<string, unknown>) => {
      registeredTools.push(tool);
    },
    appendEntry: (type: string, data?: unknown) => {
      if (data && typeof data === "object") entries.push([type, data as Record<string, unknown>]);
    },
  });

  assert.deepEqual(registeredTools, []);
  const warning = entries.find(([, payload]) => payload.code === "MCP_TOOLS_LIST_FAILED");
  assert.ok(warning, "a malformed catalog must warn, not register nothing silently");
  assert.match(String(warning[1]?.error ?? ""), /malformed catalog/i);
});

test("session_start renders 'Remnic starting' when health answers 503 not_ready (issue #2215)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      // The daemon is up but startup search warm-up has not completed — it must
      // render as starting, not offline, because recall still serves (issue #2215).
      return new Response(
        JSON.stringify({ ok: false, ready: false, warmupAttempts: 154, lastError: "StartupSyncPendingError", code: "not_ready" }),
        { status: 503 },
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
    },
  });
  await extension(pi as any);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: {
      setStatus: (key: string, value: string) => statuses.push([key, value]),
    },
    sessionManager: { getSessionId: () => "starting-status-test", getEntries: () => [] },
  });

  // The starting status is written by the background probe once the 503 not_ready answer is processed.
  await waitFor(() => statuses.length > 0, "starting status after a not_ready probe");
  assert.deepEqual(statuses, [["remnic", "Remnic starting"]]);
});

test("a successful recall refreshes a stale 'Remnic offline' label once the daemon answers", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input) => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    if (String(input).endsWith("/engram/v1/recall")) {
      return new Response(JSON.stringify({ context: "recalled context" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "proj",
      recallEnabled: true,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60_000,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "offline-refresh-test", getEntries: () => [] },
  };
  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length > 0, "offline status after the startup probe fails");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  // The same production path that clears a stale cooldown: any daemon answer marks the client reachable.
  await runCommand("remnic-status", "", ctx);
  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctx);
  await waitFor(() => statuses.length > 1, "refreshed ready status after a successful recall");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"], ["remnic", "Remnic (proj)"]]);
});

test("a session whose startup probe succeeded never gets a second setStatus", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/engram/v1/recall")) {
      return new Response(JSON.stringify({ context: "recalled context" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: true,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "healthy-session-test", getEntries: () => [] },
  };
  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length > 0, "ready status after a successful probe");
  assert.deepEqual(statuses, [["remnic", "Remnic ready"]]);

  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctx);
  await flushBackgroundChains();
  assert.deepEqual(statuses, [["remnic", "Remnic ready"]], "a successful recall on an already-ready session must not rewrite the status");
});

test("statusEnabled: false never calls setStatus even when a later recall succeeds", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input) => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    if (String(input).endsWith("/engram/v1/recall")) {
      return new Response(JSON.stringify({ context: "recalled context" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: true,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      daemonCooldownMs: 60_000,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "status-disabled-test", getEntries: () => [] },
  };
  await emit("session_start", {}, ctx);
  await flushBackgroundChains();
  assert.equal(statuses.length, 0, "no status while the daemon is down and the status UI is off");

  daemonUp = true;
  await runCommand("remnic-status", "", ctx);
  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctx);
  await flushBackgroundChains();
  assert.equal(statuses.length, 0, "no status after a successful recall with the status UI off");
});

test("a late failed startup probe preserves the ready status from a successful recall", async (t) => {
  const originalFetch = globalThis.fetch;
  let healthStarted = false;
  const { promise: heldHealth, resolve: releaseHealth } = Promise.withResolvers<void>();
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      healthStarted = true;
      await heldHealth;
      throw new Error("The socket connection was closed unexpectedly.");
    }
    if (url.endsWith("/engram/v1/recall")) {
      return new Response(JSON.stringify({ context: "recalled context" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "late-probe-test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      startupRequestTimeoutMs: 60_000,
      turnRequestTimeoutMs: 2,
      firstTurnRecallBudgetMs: 1000,
      daemonCooldownMs: 60_000,
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "late-startup-probe-test" },
  };
  await emit("session_start", {}, ctx);
  await waitFor(() => healthStarted, "startup health request held in flight");
  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctx);
  assert.deepEqual(statuses, [], "the held startup probe has not written a status yet");

  releaseHealth();
  await waitFor(() => statuses.length > 0, "status after late startup health failure");
  assert.deepEqual(statuses, [["remnic", "Remnic ready"]], "the newer successful recall must defeat the stale offline verdict");
});

test("a successful observe refreshes a stale 'Remnic offline' label exactly once", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input) => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "proj",
      recallEnabled: false,
      observeEnabled: true,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60_000,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "observe-refresh-test", getEntries: () => [] },
  };
  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length > 0, "offline status after the startup probe fails");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await runCommand("remnic-status", "", ctx);
  await emit("message_end", { message: { role: "user", content: "first turn" } }, ctx);
  await waitFor(() => statuses.length > 1, "refreshed ready status after a successful observe");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"], ["remnic", "Remnic (proj)"]]);

  await emit("message_end", { message: { role: "user", content: "second turn" } }, ctx);
  await flushBackgroundChains();
  assert.deepEqual(statuses, [["remnic", "Remnic offline"], ["remnic", "Remnic (proj)"]], "a second successful observe adds no setStatus");
});

test("a failed recall after the offline label never refreshes the status", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input) => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    if (String(input).endsWith("/engram/v1/recall")) {
      return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: true,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60_000,
      observeMaxRetries: 0,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "failed-recall-test", getEntries: () => [] },
  };
  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length > 0, "offline status after the startup probe fails");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await runCommand("remnic-status", "", ctx);
  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctx);
  await flushBackgroundChains();
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]], "a failed recall must not touch the status label");
});

test("the offline label flag is per session: successes flip only their own session's label", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input) => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    if (String(input).endsWith("/engram/v1/recall")) {
      return new Response(JSON.stringify({ context: "recalled context" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statusesA: Array<[string, string]> = [];
  const statusesB: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "proj",
      recallEnabled: true,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60_000,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctxA = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statusesA.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "two-session-offline", getEntries: () => [] },
  };
  const ctxB = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statusesB.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "two-session-ready", getEntries: () => [] },
  };
  await emit("session_start", {}, ctxA);
  await waitFor(() => statusesA.length > 0, "offline status on the first session");
  assert.deepEqual(statusesA, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await emit("session_start", {}, ctxB);
  await waitFor(() => statusesB.length > 0, "ready status on the second session");
  assert.deepEqual(statusesB, [["remnic", "Remnic (proj)"]]);

  await runCommand("remnic-status", "", ctxA);
  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctxB);
  await flushBackgroundChains();
  assert.deepEqual(statusesB, [["remnic", "Remnic (proj)"]], "a success in the ready session adds no setStatus");
  assert.deepEqual(statusesA, [["remnic", "Remnic offline"]], "a success in the ready session does not change the offline session's label");
  await emit("before_agent_start", { prompt: "hello", systemPrompt: "" }, ctxA);
  await waitFor(() => statusesA.length > 1, "the offline session's own success flips its label");
  assert.deepEqual(statusesA, [["remnic", "Remnic offline"], ["remnic", "Remnic (proj)"]]);
  assert.deepEqual(statusesB, [["remnic", "Remnic (proj)"]]);
});

test("a successful observe does not overwrite the recall-paused status", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    if (url.endsWith("/engram/v1/recall")) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
        );
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config = {
    ...baseConfig(),
    authToken: "paused-status-test-token",
    recallEnabled: true,
    observeEnabled: true,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: true,
    turnRequestTimeoutMs: 2,
    firstTurnRecallBudgetMs: 1000,
    daemonCooldownMs: 60_000,
    recallTimeoutThreshold: 1,
    recallTimeoutWindow: 1,
    observeMaxRetries: 0,
  };
  t.after(() => {
    resetProcessRecallBreakerForTest(config);
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({ config });
  await extension(pi);
  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "offline-then-paused-test" },
  };

  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length > 0, "offline label from the startup probe");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await runCommand("remnic-status", "", ctx);
  await emit("before_agent_start", { prompt: "timeout recall", systemPrompt: "" }, ctx);
  await waitFor(
    () => statuses.at(-1)?.[1] === "Remnic recall paused (timeouts delayed operations; auto-retry after cooldown)",
    "recall timeout breaker status",
  );

  await runCommand("remnic-status", "", ctx);
  await emit("message_end", { message: { role: "user", content: "observe while recall is paused" } }, ctx);
  await flushBackgroundChains();
  assert.deepEqual(statuses, [
    ["remnic", "Remnic offline"],
    ["remnic", "Remnic recall paused (timeouts delayed operations; auto-retry after cooldown)"],
  ]);
});

test("a successful observe in another session does not show ready while the shared recall breaker is tripped", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    if (url.endsWith("/engram/v1/recall")) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
        );
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config = {
    ...baseConfig(),
    authToken: "two-session-paused-test-token",
    namespace: "proj",
    recallEnabled: true,
    observeEnabled: true,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: true,
    turnRequestTimeoutMs: 2,
    firstTurnRecallBudgetMs: 1000,
    daemonCooldownMs: 60_000,
    recallTimeoutThreshold: 1,
    recallTimeoutWindow: 1,
    observeMaxRetries: 0,
  };
  t.after(() => {
    resetProcessRecallBreakerForTest(config);
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statusesA: Array<[string, string]> = [];
  const statusesB: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({ config });
  await extension(pi);
  const ctxFor = (id: string, statuses: Array<[string, string]>) => ({
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => id },
  });
  const ctxA = ctxFor("two-session-a", statusesA);
  const ctxB = ctxFor("two-session-b", statusesB);
  const paused = "Remnic recall paused (timeouts delayed operations; auto-retry after cooldown)";

  await emit("session_start", {}, ctxA);
  await waitFor(() => statusesA.length > 0, "session A offline label");
  assert.deepEqual(statusesA, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await emit("session_start", {}, ctxB);
  await waitFor(() => statusesB.length > 0, "session B startup label");
  await emit("before_agent_start", { prompt: "timeout recall", systemPrompt: "" }, ctxB);
  await waitFor(() => statusesB.at(-1)?.[1] === paused, "session B paused label");

  await runCommand("remnic-status", "", ctxA);
  await emit("message_end", { message: { role: "user", content: "observe on A while recall is paused" } }, ctxA);
  await flushBackgroundChains();
  assert.deepEqual(statusesA, [
    ["remnic", "Remnic offline"],
    ["remnic", paused],
  ]);
});

test("restarting a session against a reachable daemon clears the stale offline flag", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async () => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const config = {
    ...baseConfig(),
    authToken: "restart-clears-offline-test-token",
    namespace: "proj",
    recallEnabled: false,
    observeEnabled: true,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: true,
    daemonCooldownMs: 0,
    observeMaxRetries: 0,
  };
  t.after(() => {
    resetProcessRecallBreakerForTest(config);
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  await createRemnicPiExtension({ config })(pi);
  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "restart-clears-offline-test" },
  };

  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length === 1, "offline label from the first startup probe");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length === 2, "ready label from the second startup probe");
  assert.deepEqual(statuses.at(-1), ["remnic", "Remnic (proj)"]);

  await emit("message_end", { message: { role: "user", content: "observe after the restart" } }, ctx);
  await flushBackgroundChains();
  assert.equal(statuses.length, 2, "the ready label is already shown, so the observe has nothing to refresh");
});

test("a successful manual /remnic-recall refreshes the offline label when auto recall and observe are off", async (t) => {
  const originalFetch = globalThis.fetch;
  let daemonUp = false;
  globalThis.fetch = async () => {
    if (!daemonUp) throw new Error("The socket connection was closed unexpectedly.");
    return new Response(JSON.stringify({ context: "manual context" }), { status: 200 });
  };
  const config = {
    ...baseConfig(),
    authToken: "manual-recall-refresh-test-token",
    namespace: "proj",
    recallEnabled: false,
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: true,
    daemonCooldownMs: 0,
  };
  t.after(() => {
    resetProcessRecallBreakerForTest(config);
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  await createRemnicPiExtension({ config })(pi);
  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "manual-recall-refresh-test" },
  };

  await emit("session_start", {}, ctx);
  await waitFor(() => statuses.length === 1, "offline label from the startup probe");
  assert.deepEqual(statuses, [["remnic", "Remnic offline"]]);

  daemonUp = true;
  await runCommand("remnic-recall", "anything", ctx);
  assert.deepEqual(statuses, [
    ["remnic", "Remnic offline"],
    ["remnic", "Remnic (proj)"],
  ]);
});

test("observeMessages only records dedupe hashes after a successful observe", async () => {
  const observedHashes = new Set<string>();
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "retry-test" },
  };
  let calls = 0;
  const client: { observe: () => Promise<void> } = {
    observe: async () => {
      calls += 1;
      throw new Error("offline");
    },
  };

  await observeMessages(ctx, client as any, [{ id: "same-1", role: "user", content: "same prompt" }], observedHashes);

  assert.equal(calls, 1);
  assert.equal(observedHashes.size, 0);

  client.observe = async () => {
    calls += 1;
  };

  await observeMessages(ctx, client as any, [{ id: "same-1", role: "user", content: "same prompt" }], observedHashes);
  await observeMessages(ctx, client as any, [{ id: "same-1", role: "user", content: "same prompt" }], observedHashes);

  assert.equal(calls, 2);
  assert.equal(observedHashes.size, 1);
});

test("observeMessages caps persisted dedupe hashes during long sessions", async () => {
  const observedHashes = new Set<string>();
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "cap-test" },
  };
  const client: { observe: () => Promise<void> } = {
    observe: async () => undefined,
  };

  for (let index = 0; index < 2005; index++) {
    await observeMessages(ctx, client as any, [{ id: `message-${index}`, role: "user", content: `message ${index}` }], observedHashes);
  }

  assert.equal(observedHashes.size, 2000);
});

test("observeMessages preserves repeated turns without stable Pi identity", async () => {
  const observedHashes = new Set<string>();
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "repeat-test" },
  };
  const batches: unknown[][] = [];
  const client: { observe: (_sessionKey: string, _cwd: string, messages: unknown[]) => Promise<void> } = {
    observe: async (_sessionKey, _cwd, messages) => {
      batches.push(messages);
    },
  };

  await observeMessages(ctx, client as any, [{ role: "user", content: "yes" }], observedHashes);
  await observeMessages(ctx, client as any, [{ role: "user", content: "yes" }], observedHashes);

  assert.equal(batches.length, 2);
  assert.equal(observedHashes.size, 0);
});

test("observeMessages preserves repeated multi-message turns without stable Pi identity", async () => {
  const observedHashes = new Set<string>();
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "repeat-multi-message-test" },
  };
  const batches: unknown[][] = [];
  const client: { observe: (_sessionKey: string, _cwd: string, messages: unknown[]) => Promise<void> } = {
    observe: async (_sessionKey, _cwd, messages) => {
      batches.push(messages);
    },
  };
  const turn = [
    { role: "assistant", content: "done" },
    { role: "bashExecution", command: "npm test", output: "passed" },
  ];

  await observeMessages(ctx, client as any, turn, observedHashes);
  await observeMessages(ctx, client as any, turn, observedHashes);

  assert.equal(batches.length, 2);
  assert.deepEqual(batches.map((batch) => batch.length), [2, 2]);
  assert.equal(observedHashes.size, 0);
});

test("observeMessages dedupes replayed Pi entries with stable identity", async () => {
  const observedHashes = new Set<string>();
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "entry-test" },
  };
  let calls = 0;
  const client: { observe: () => Promise<void> } = {
    observe: async () => {
      calls += 1;
    },
  };
  const raw = [{ id: "entry-1", role: "user", content: "yes" }];

  await observeMessages(ctx, client as any, raw, observedHashes);
  await observeMessages(ctx, client as any, raw, observedHashes);

  assert.equal(calls, 1);
  assert.equal(observedHashes.size, 1);
});

test("session_shutdown preserves Pi branch entry identity before observing", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<Record<string, any>> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "branch-entry-test",
      getEntries: () => [],
      getBranch: () => [
        {
          id: "entry-1",
          timestamp: 1710000000000,
          message: { role: "user", content: "remember this" },
        },
        { id: "entry-2", message: { role: "user", content: "repeat", timestamp: 12345 } },
        { id: "entry-3", message: { role: "user", content: "repeat", timestamp: 12345 } },
      ],
    },
  };

  await emit("session_shutdown", {}, ctx);

  assert.equal(observeBodies.length, 1);
  const rawContent = observeBodies[0].messages?.[0]?.rawContent as Record<string, unknown>;
  assert.equal(rawContent.entryId, "entry-1");
  assert.equal(rawContent.timestamp, 1710000000000);
  assert.deepEqual(
    observeBodies[0].messages.map((m: { rawContent: { entryId: string } }) => m.rawContent.entryId),
    ["entry-1", "entry-2", "entry-3"],
    "distinct unqueued entries retain their identity even with equal timestamps and content",
  );
});

test("session_shutdown skips branch messages already observed at turn_end", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<Record<string, any>> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const message = { role: "assistant", content: "done" };
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "shutdown-live-observed-test",
      getEntries: () => [],
      getBranch: () => [{ id: "entry-1", message }],
    },
  };

  await emit("turn_end", { message }, ctx);
  await emit("session_shutdown", {}, ctx);

  assert.equal(observeBodies.length, 1);
  assert.equal(observeBodies[0].messages?.[0]?.rawContent?.entryId, undefined);
});

test("message_end observes user prompts before shutdown replay", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<Record<string, any>> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const message = { role: "user", content: "remember my preference" };
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "message-end-live-observed-test",
      getEntries: () => [],
      getBranch: () => [{ id: "entry-1", message }],
    },
  };

  await emit("message_end", { message }, ctx);
  await emit("session_shutdown", {}, ctx);

  assert.equal(observeBodies.length, 1);
  assert.equal(observeBodies[0].messages?.[0]?.content, "remember my preference");
});

test("agent_end does not duplicate turn_end observation", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "agent-end-duplicate-test" },
  };
  const message = { role: "assistant", content: "done" };

  await emit("turn_end", { message }, ctx);
  await emit("agent_end", { messages: [message] }, ctx);

  assert.equal(observeBodies.length, 1);
});

test("buildCompactionSummary returns empty content for empty compaction preparations", () => {
  assert.equal(buildCompactionSummary({}), "");
});

test("buildCompactionSummary includes only meaningful compaction content", () => {
  const summary = buildCompactionSummary({
    messagesToSummarize: [
      { role: "user", content: "keep this" },
      { role: "bashExecution", command: "private", output: "secret", excludeFromContext: true },
    ],
  });

  assert.ok(summary.includes("## Remnic Pi Context Checkpoint"));
  assert.ok(summary.includes("[user] keep this"));
  assert.equal(summary.includes("private"), false);
  assert.equal(summary.includes("secret"), false);
});

test("session_before_compact records token counts only when Pi supplies both counts", async (t) => {
  const originalFetch = globalThis.fetch;
  const compactionRecords: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.endsWith("/engram/v1/lcm/compaction/record")) {
      compactionRecords.push(body);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "compact-token-count-test" },
  };
  const messagesToSummarize = [{ role: "user", content: "compact this" }];

  await emit("session_before_compact", { preparation: { tokensBefore: 100, messagesToSummarize } }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(compactionRecords.length, 0);

  await emit("session_before_compact", { preparation: { tokensBefore: 100, tokensAfter: 42 } }, ctx);
  assert.equal(compactionRecords.length, 1);
  assert.equal(compactionRecords[0].tokensBefore, 100);
  assert.equal(compactionRecords[0].tokensAfter, 42);
});

test("session_before_compact surfaces checkpoint write failures without dropping compaction result", async (t) => {
  const originalFetch = globalThis.fetch;
  const notifications: Array<{ message: string; level: string }> = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/mcp")) {
      return new Response(JSON.stringify({ error: { message: "checkpoint unavailable" } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const result = await emit(
    "session_before_compact",
    {
      preparation: {
        tokensBefore: 100,
        tokensAfter: 42,
        messagesToSummarize: [{ role: "user", content: "compact this" }],
      },
    },
    {
      cwd: "/tmp/remnic-pi",
      sessionManager: { getSessionId: () => "compact-checkpoint-failure-test" },
      ui: {
        notify(message: string, level: string) {
          notifications.push({ message, level });
        },
      },
    },
  );

  assert.ok(result && typeof result === "object" && "compaction" in result);
  assert.ok(
    notifications.some(
      (notification) =>
        notification.level === "warning" &&
        notification.message.includes("Remnic context checkpoint failed"),
    ),
  );
});

// A daemon that holds a request open forever is what the 2026-11-16 fleet saw: the LCM flush waited behind an
// unreachable extraction LLM. omp gives a hook handler ~30s; the plugin must answer inside that, not at requestTimeoutMs.
async function startStubDaemon(
  handler: (pathname: string, respond: (delayMs?: number) => void, req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; hits: Map<string, number>; close: () => Promise<void> }> {
  const hits = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const pathname = String(req.url);
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
    req.resume();
    const respond = (delayMs = 0) => {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: { content: [] } }));
      }, delayMs);
    };
    handler(pathname, respond, req, res);
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  // SAFETY: listen(0, host) binds a TCP socket, so address() is an AddressInfo, never a pipe-path string.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => {
      const closed = Promise.withResolvers<void>();
      server.closeAllConnections();
      server.close(() => closed.resolve());
      return closed.promise;
    },
  };
}

test("session_before_compact answers inside the turn budget when the daemon never answers the flush", async (t) => {
  const daemon = await startStubDaemon((pathname, respond) => {
    if (pathname.endsWith("/lcm/compaction/flush")) return; // held open forever
    respond();
  });
  t.after(() => daemon.close());
  const notifications: Array<{ message: string; level: string }> = [];

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      remnicDaemonUrl: daemon.url,
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      requestTimeoutMs: 8000,
      turnRequestTimeoutMs: 400,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const startedAt = Date.now();
  const result = await emit(
    "session_before_compact",
    { preparation: { tokensBefore: 100, tokensAfter: 42, messagesToSummarize: [{ role: "user", content: "compact this" }] } },
    {
      cwd: "/tmp/remnic-pi",
      sessionManager: { getSessionId: () => "compact-flush-hang-test" },
      ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
    },
  );
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 2000, `the hook took ${elapsedMs}ms; it must end at the 400ms turn budget, not requestTimeoutMs`);
  assert.equal(result, undefined, "a flush that timed out leaves Pi's own compaction alone");
  assert.equal(daemon.hits.get("/engram/v1/lcm/compaction/flush"), 1, "no retry inside the hook");
  assert.equal(daemon.hits.get("/engram/v1/lcm/compaction/record") ?? 0, 0, "later calls are skipped once the flush failed");
  assert.ok(
    notifications.some((n) => n.level === "warning" && n.message.includes("Remnic LCM flush failed")),
    "the timeout is surfaced as a warning",
  );
});

test("session_before_compact shares one deadline across flush, record and checkpoint", async (t) => {
  const daemon = await startStubDaemon((pathname, respond) => {
    if (pathname === "/mcp") return; // the checkpoint never answers
    respond(250);
  });
  t.after(() => daemon.close());
  const notifications: Array<{ message: string; level: string }> = [];

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      remnicDaemonUrl: daemon.url,
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      requestTimeoutMs: 8000,
      turnRequestTimeoutMs: 900,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const startedAt = Date.now();
  const result = await emit(
    "session_before_compact",
    { preparation: { tokensBefore: 100, tokensAfter: 42, messagesToSummarize: [{ role: "user", content: "compact this" }] } },
    {
      cwd: "/tmp/remnic-pi",
      sessionManager: { getSessionId: () => "compact-one-deadline-test" },
      ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
    },
  );
  const elapsedMs = Date.now() - startedAt;

  // flush 250ms + record 250ms leave ~400ms for the checkpoint. Per-call budgets would let it run to 900ms or more.
  assert.ok(elapsedMs < 1300, `the three calls took ${elapsedMs}ms; they share one 900ms deadline`);
  assert.ok(result instanceof Object && "compaction" in result, "the compaction summary is still returned");
  assert.ok(
    notifications.some((n) => n.level === "warning" && n.message.includes("Remnic context checkpoint failed")),
    "the checkpoint timeout is surfaced as a warning",
  );
});

test("before_agent_start refreshes recall context across sessions", async (t) => {
  const originalFetch = globalThis.fetch;
  const recallBodies: Array<{ sessionKey?: string }> = [];
  let recallCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.endsWith("/engram/v1/recall")) {
      recallBodies.push(body as { sessionKey?: string });
      recallCalls += 1;
    }
    return new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const session1Ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "session-1" },
  };
  const session2Ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "session-2" },
  };
  const event = { prompt: "same prompt", systemPrompt: "" };

  // Session 1: recall fires on first before_agent_start, not session_start
  await emit("session_start", {}, session1Ctx);
  assert.equal(recallCalls, 0);

  const first = await emit("before_agent_start", event, session1Ctx) as { systemPrompt?: string };
  assert.equal(recallCalls, 1);
  assert.ok(first?.systemPrompt?.includes("remembered context"));

  await emit("session_shutdown", {}, session1Ctx);

  // Session 2: recall fires again on first before_agent_start
  await emit("session_start", {}, session2Ctx);
  assert.equal(recallCalls, 1);

  const second = await emit("before_agent_start", event, session2Ctx) as { systemPrompt?: string };
  assert.equal(recallCalls, 2);
  assert.ok(second?.systemPrompt?.includes("remembered context"));
});

test("before_agent_start injects cached recall across successive turns in the same session", async (t) => {
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/recall")) {
      recallCalls += 1;
    }
    return new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "repeat-context-test" },
  };
  const event = { prompt: "continue", systemPrompt: "" };

  await emit("session_start", {}, ctx);
  assert.equal(recallCalls, 0);

  const first = await emit("before_agent_start", event, ctx) as { systemPrompt?: string };
  assert.equal(recallCalls, 1, "recall fired on first before_agent_start");
  const second = await emit("before_agent_start", event, ctx) as { systemPrompt?: string };
  const third = await emit("before_agent_start", event, ctx) as { systemPrompt?: string };

  assert.equal(recallCalls, 1, "no additional recall on subsequent before_agent_start events");
  assert.ok(first?.systemPrompt?.includes("remembered context"));
  assert.ok(second?.systemPrompt?.includes("remembered context"));
  assert.ok(third?.systemPrompt?.includes("remembered context"));
});

test("direct legacy config receives recall breaker defaults", () => {
  const { recallTimeoutThreshold: _threshold, recallTimeoutWindow: _window, ...legacyConfig } = baseConfig();

  assert.doesNotThrow(() => createRemnicPiExtension({ config: legacyConfig }));
});
test("empty recall at first before_agent_start does not inject context but a later session with content does", async (t) => {
  const originalFetch = globalThis.fetch;
  let recallCallIndex = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", namespace: "default" }), { status: 200 });
    }
    if (url.endsWith("/mcp")) return Response.json({ result: {} });
    recallCallIndex += 1;
    return new Response(JSON.stringify({ context: recallCallIndex === 1 ? "" : "remembered context" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const session1Ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "empty-recall-session" },
  };
  const session2Ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "content-recall-session" },
  };
  const event = { prompt: "same prompt", systemPrompt: "" };

  // Session 1: recall returns empty → no cached context → before_agent_start returns undefined
  await emit("session_start", {}, session1Ctx);
  assert.equal(await emit("before_agent_start", event, session1Ctx), undefined);
  await emit("session_shutdown", {}, session1Ctx);

  // Session 2: recall returns content → cachedContext populated → before_agent_start injects
  await emit("session_start", {}, session2Ctx);
  const result = await emit("before_agent_start", event, session2Ctx) as { systemPrompt?: string };

  assert.ok(result?.systemPrompt?.includes("remembered context"));
});

test("before_agent_start appends cached context to the system prompt", async (t) => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
	t.after(() => {
		globalThis.fetch = originalFetch;
	});

	const { pi, emit } = makePiHarness();
	const extension = createRemnicPiExtension({
		config: {
			...baseConfig(),
			authToken: "test-token",
			observeEnabled: false,
			compactionEnabled: false,
		},
	});
	await extension(pi as any);

	const ctx = {
		cwd: "/tmp/remnic-pi",
		sessionManager: { getSessionId: () => "append-recall-test" },
	};

	await emit("session_start", {}, ctx);

	const result = await emit("before_agent_start", { prompt: "same prompt", systemPrompt: "base system prompt" }, ctx) as { systemPrompt?: string };

	assert.ok(result?.systemPrompt?.includes("remembered context"));
	assert.ok(result?.systemPrompt?.startsWith("base system prompt"));
});

test("before_agent_start does not load full session history", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const sessionManager = {
    getSessionId: () => "history-free-context",
    getEntries: () => {
      throw new Error("getEntries should not be called");
    },
    getBranch: () => {
      throw new Error("getBranch should not be called");
    },
  };

  const ctx = { cwd: "/tmp/remnic-pi", sessionManager };
  await emit("session_start", {}, ctx);

  const result = await emit("before_agent_start", { prompt: "same prompt", systemPrompt: "" }, ctx) as { systemPrompt?: string };

  assert.ok(result?.systemPrompt?.includes("remembered context"));
});

test("before_agent_start skips stale Pi ctx before snapshot", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ context: "should not be used" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const stale = makeStaleCtx({ sessionId: "stale-before-snapshot" });
  stale.markStale();

  const result = await emit("before_agent_start", { prompt: "same prompt", systemPrompt: "" }, stale.ctx);

  assert.equal(result, undefined);
  assert.equal(calls, 0);
  assert.deepEqual(stale.notifications, []);
});

test("before_agent_start keeps pi:default fallback when session manager is missing", async (t) => {
  const originalFetch = globalThis.fetch;
  const recallBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/recall")) {
      recallBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    }
    return new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const noopCtx = { cwd: "/tmp/remnic-pi" };
  await emit("session_start", {}, noopCtx);

  // Recall fires on first before_agent_start, not session_start
  assert.equal(recallBodies.length, 0);

  const result = await emit("before_agent_start", { prompt: "same prompt", systemPrompt: "" }, noopCtx) as { systemPrompt?: string };

  assert.equal(recallBodies.length, 1);
  assert.equal(recallBodies[0]?.sessionKey, "pi:default");
  assert.equal(recallBodies[0]?.cwd, "/tmp/remnic-pi");
  assert.ok(result?.systemPrompt?.includes("remembered context"));
});

test("recall context truncation stays within the configured budget", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ context: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" }), { status: 200 });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      recallBudgetChars: 40,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "recall-budget-test" },
  };
  await emit("session_start", {}, ctx);

  const result = await emit("before_agent_start", { prompt: "same prompt", systemPrompt: "" }, ctx) as { systemPrompt?: string };

  const text = result?.systemPrompt ?? "";
  const startMarker = "\n\n[Remnic context truncated]";
  const truncatedAt = text.indexOf(startMarker);
  assert.notEqual(truncatedAt, -1, "truncation marker present");
  // The cached context meets its budget; the \n\n separator adds 2 chars to systemPrompt.
  assert.ok(text.length <= 42, `system prompt length ${text.length} ≤ 42`);
});

test("before_agent_start fires recall on first event and caches the result", async (t) => {
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/engram/v1/recall")) {
      recallCalls += 1;
    }
    return new Response(JSON.stringify({ context: "remembered context" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "first-context-recall" },
  };
  const event = { prompt: "same prompt", systemPrompt: "" };

  // No recall at session_start
  await emit("session_start", {}, ctx);
  assert.equal(recallCalls, 0);

  // First before_agent_start fires recall and caches the result
  const result = await emit("before_agent_start", event, ctx) as { systemPrompt?: string };
  assert.equal(recallCalls, 1, "recall fired on first before_agent_start");
  assert.ok(result?.systemPrompt?.includes("remembered context"), "context was injected");
});

test("before_agent_start recall failure notification survives stale Pi ctx after await", async (t) => {
  const originalFetch = globalThis.fetch;
  const stale = makeStaleCtx({ sessionId: "stale-context-recall" });
  globalThis.fetch = async (input) => {
    const url = String(input);
    // Let health and namespace probes succeed so snapshotPiContext works
    // during the before_agent_start handler.  Only the recall call marks the ctx stale.
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "ok", namespace: "default" }), { status: 200 });
    }
    if (url.endsWith("/mcp")) return Response.json({ result: {} });
    stale.markStale();
    throw new Error("offline");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  // session_start does not fire recall
  await assert.doesNotReject(() =>
    emit("session_start", {}, stale.ctx)
  );

  // before_agent_start recall fires and fails; notification survives stale ctx.
  await assert.doesNotReject(() =>
    emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, stale.ctx)
  );
  assert.deepEqual(stale.notifications, [
    { message: "Remnic recall unavailable: offline", level: "warning" },
  ]);
});

test("observe failure notification survives stale Pi ctx after await", async (t) => {
  const originalFetch = globalThis.fetch;
  const stale = makeStaleCtx({ sessionId: "stale-observe" });
  globalThis.fetch = async () => {
    stale.markStale();
    throw new Error("observe offline");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      observeOutboxPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-stale-observe-")), "observe-outbox.jsonl"),
    },
  });
  await extension(pi as any);

  await assert.doesNotReject(() =>
    emit("message_end", { message: { id: "m1", role: "user", content: "remember this" } }, stale.ctx)
  );
  // Ambiguous failures queue durably instead of dropping the turn; the
  // deferral notification still fires through the captured (stale) notifier.
  assert.equal(stale.notifications.length, 1);
  assert.equal(stale.notifications[0].level, "warning");
  assert.match(stale.notifications[0].message, /queued durably/);
  assert.match(stale.notifications[0].message, /observe offline/);
});

test("compaction failure notification survives stale Pi ctx after await", async (t) => {
  const originalFetch = globalThis.fetch;
  const stale = makeStaleCtx({ sessionId: "stale-compaction" });
  globalThis.fetch = async () => {
    stale.markStale();
    throw new Error("flush offline");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  await assert.doesNotReject(() => emit("session_before_compact", { preparation: {} }, stale.ctx));
  assert.deepEqual(stale.notifications, [
    { message: "Remnic LCM flush failed: flush offline", level: "warning" },
  ]);
});

test("command handlers notify with captured context after stale Pi ctx", async (t) => {
  const originalFetch = globalThis.fetch;
  const stale = makeStaleCtx({ sessionId: "stale-command" });
  const recallBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    recallBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    stale.markStale();
    return new Response(JSON.stringify({ context: "remembered command context" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, runCommand } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as any);

  await assert.doesNotReject(() => runCommand("remnic-recall", "same prompt", stale.ctx));
  assert.equal(recallBodies[0].sessionKey, "pi:stale-command");
  assert.equal(recallBodies[0].cwd, "/tmp/remnic-pi");
  assert.deepEqual(stale.notifications, [
    { message: "remembered command context", level: "info" },
  ]);
});

test("registered MCP tools strip nested session-owned params before forwarding", async (t) => {
  const originalFetch = globalThis.fetch;
  const registeredTools: any[] = [];
  const forwardedArguments: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "tools/list") {
      return new Response(JSON.stringify({
        result: {
          tools: [
            {
              name: "remnic.search",
              description: "Search",
              inputSchema: {
                type: "object",
                properties: {
                  filter: {
                    type: "object",
                    properties: {
                      sessionKey: { type: "string" },
                      namespace: { type: "string" },
                      cwd: { type: "string" },
                      query: { type: "string" },
                    },
                    required: ["sessionKey", "namespace", "cwd", "query"],
                  },
                },
                required: ["filter"],
              },
            },
          ],
        },
      }), { status: 200 });
    }
    if (body.method === "tools/call") {
      forwardedArguments.push(body.params.arguments);
      return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    }
    return new Response(JSON.stringify({ result: {} }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "configured-namespace",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
    },
  });
  await extension({
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool: Record<string, unknown>) => {
      registeredTools.push(tool);
    },
    appendEntry: () => undefined,
  });

  assert.equal(registeredTools.length, 1);
  assert.deepEqual(registeredTools[0].parameters.properties.filter.properties, {
    query: { type: "string" },
  });
  assert.deepEqual(registeredTools[0].parameters.properties.filter.required, ["query"]);

  await registeredTools[0].execute(
    "tool-call-1",
    {
      filter: {
        sessionKey: "attacker-session",
        namespace: "attacker-namespace",
        cwd: "/attacker",
        query: "keep",
        nested: [{ cwd: "/nested-attacker", value: 1 }],
      },
    },
    undefined,
    undefined,
    {
      cwd: "/safe/project",
      sessionManager: { getSessionId: () => "safe-session" },
    },
  );

  assert.deepEqual(forwardedArguments, [
    {
      filter: {
        query: "keep",
        nested: [{ value: 1 }],
      },
      sessionKey: "pi:safe-session",
      namespace: "configured-namespace",
      cwd: "/safe/project",
    },
  ]);
});

test("MCP recall diagnostics remain available after the recall timeout breaker trips", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "tools/list") {
      return new Response(JSON.stringify({
        result: {
          tools: [
            { name: "remnic.recall", inputSchema: { type: "object" } },
            { name: "remnic.recall_explain", inputSchema: { type: "object" } },
          ],
        },
      }), { status: 200 });
    }
    if (body.params?.name === "remnic.recall") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
        );
      });
    }
    return new Response(JSON.stringify({ result: { summary: "last recall" } }), { status: 200 });
  };
  t.after(() => {
    resetProcessRecallBreakerForTest({
      ...baseConfig(),
      authToken: "test-token",
      recallTimeoutThreshold: 1,
      recallTimeoutWindow: 1,
    });
    globalThis.fetch = originalFetch;
  });

  const registeredTools: Record<string, unknown>[] = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      statusEnabled: false,
      mcpToolsEnabled: true,
      requestTimeoutMs: 2,
      recallTimeoutThreshold: 1,
      recallTimeoutWindow: 1,
    },
  });
  const pi: PiApi = {
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (tool) => registeredTools.push(tool),
    appendEntry: () => undefined,
  };
  await extension(pi);

  const recallTool = registeredTools.find((tool) => tool.name === "remnic_recall");
  const explainTool = registeredTools.find((tool) => tool.name === "remnic_recall_explain");
  assert.ok(recallTool);
  assert.ok(explainTool);
  const recallExecute = recallTool.execute;
  const explainExecute = explainTool.execute;
  if (typeof recallExecute !== "function" || typeof explainExecute !== "function") {
    throw new Error("expected registered MCP tools to provide execute handlers");
  }

  const context = { cwd: "/tmp/remnic-pi", sessionManager: { getSessionId: () => "mcp-diagnostics" } };
  await assert.rejects(
    () => recallExecute("call-1", { query: "trip" }, undefined, undefined, context),
    /timed out/,
  );
  const diagnosticResult = await explainExecute("call-2", {}, undefined, undefined, context);
  assert.match(JSON.stringify(diagnosticResult), /last recall/);
});

test("remnic-why remains available after the recall timeout breaker trips", async (t) => {
  const config = {
    ...baseConfig(),
    authToken: "why-test-token",
    recallEnabled: false,
    observeEnabled: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: false,
    requestTimeoutMs: 2,
    recallTimeoutThreshold: 1,
    recallTimeoutWindow: 1,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/recall")) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
        );
      });
    }
    return new Response(JSON.stringify({ summary: "last recall" }), { status: 200 });
  };
  t.after(() => {
    resetProcessRecallBreakerForTest(config);
    globalThis.fetch = originalFetch;
  });

  const { pi, runCommand } = makePiHarness();
  await createRemnicPiExtension({ config })(pi);
  const notifications: Array<{ message: string; level: string }> = [];
  const context = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "why-diagnostic" },
  };

  await runCommand("remnic-recall", "trip", context);
  await runCommand("remnic-why", "", context);

  assert.deepEqual(notifications.at(-1), { message: JSON.stringify({ summary: "last recall" }, null, 2), level: "info" });
});

test("matchRemnicMcpToolName normalizes only the recognized Remnic namespace", () => {
  assert.deepEqual(matchRemnicMcpToolName("remnic_recall"), {
    serverToolName: "remnic_recall",
    piToolName: "remnic_recall",
  });
  assert.deepEqual(matchRemnicMcpToolName("remnic_set_coding_context"), {
    serverToolName: "remnic_set_coding_context",
    piToolName: "remnic_set_coding_context",
  });
  assert.deepEqual(matchRemnicMcpToolName("remnic.recall"), {
    serverToolName: "remnic.recall",
    piToolName: "remnic_recall",
  });
  assert.deepEqual(matchRemnicMcpToolName("remnic.recall_explain"), {
    serverToolName: "remnic.recall_explain",
    piToolName: "remnic_recall_explain",
  });

  assert.equal(matchRemnicMcpToolName("myremnic_recall"), null);
  assert.equal(matchRemnicMcpToolName("prefix_remnic_recall"), null);
  assert.equal(matchRemnicMcpToolName("remnic"), null);
  assert.equal(matchRemnicMcpToolName("remnic."), null);
  assert.equal(matchRemnicMcpToolName("remnic_"), null);
  assert.equal(matchRemnicMcpToolName(""), null);
  assert.equal(matchRemnicMcpToolName(undefined), null);
  assert.equal(matchRemnicMcpToolName(42), null);
  assert.equal(matchRemnicMcpToolName("remnic_!"), null);
  assert.equal(matchRemnicMcpToolName("remnic.recall!"), null);
});

type RegisteredTool = Record<string, unknown> & {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<unknown>;
};

async function registerToolsFromCatalog(catalogToolNames: string[]): Promise<{
  registeredTools: RegisteredTool[];
  calledToolNames: string[];
  appendedEntries: Array<{ customType: string; data: unknown }>;
}> {
  const originalFetch = globalThis.fetch;
  const registeredTools: RegisteredTool[] = [];
  const calledToolNames: string[] = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  try {
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: { name?: string };
      };
      if (body.method === "tools/list") {
        return new Response(JSON.stringify({
          result: {
            tools: catalogToolNames.map((name) => ({ name, inputSchema: { type: "object" } })),
          },
        }), { status: 200 });
      }
      if (body.method === "tools/call") {
        calledToolNames.push(body.params?.name ?? "");
        return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    };

    const extension = createRemnicPiExtension({
      config: {
        ...baseConfig(),
        authToken: "catalog-test-token",
        namespace: "configured-namespace",
        recallEnabled: false,
        observeEnabled: false,
        compactionEnabled: false,
        statusEnabled: false,
        mcpToolsEnabled: true,
      },
    });
    await loadLikeOmp(extension, {
      on: () => undefined,
      registerCommand: () => undefined,
      registerTool: (tool: Record<string, unknown>) => registeredTools.push(tool as RegisteredTool),
      appendEntry: (customType: string, data?: unknown) => appendedEntries.push({ customType, data }),
    });

    const firstTool = registeredTools[0];
    if (firstTool) {
      await firstTool.execute("call-1", { query: "q" }, undefined, undefined, {
        cwd: "/tmp/remnic-pi",
        sessionManager: { getSessionId: () => "catalog-tool" },
      });
    }

    return { registeredTools, calledToolNames, appendedEntries };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("underscore-form MCP catalogs register Pi-safe tools that call the catalog tool name", async () => {
  const { registeredTools, calledToolNames } = await registerToolsFromCatalog([
    "remnic_recall",
    "remnic_recall_explain",
    "remnic_set_coding_context",
  ]);

  assert.deepEqual(
    registeredTools.map((tool) => tool.name),
    ["remnic_recall", "remnic_recall_explain", "remnic_set_coding_context"],
  );
  assert.equal(registeredTools[0].label, "remnic_recall");

  assert.deepEqual(calledToolNames, ["remnic_recall"]);
});

test("legacy dotted MCP catalogs keep working and call the dotted server-side name", async () => {
  const { registeredTools, calledToolNames } = await registerToolsFromCatalog([
    "remnic.recall",
    "remnic.recall_explain",
    "remnic.set_coding_context",
  ]);

  assert.deepEqual(
    registeredTools.map((tool) => tool.name),
    ["remnic_recall", "remnic_recall_explain", "remnic_set_coding_context"],
  );
  assert.equal(registeredTools[0].label, "remnic.recall");

  assert.deepEqual(calledToolNames, ["remnic.recall"]);
});

test("non-Remnic and malformed catalog names are excluded without accidental normalization", async () => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    const { registeredTools, appendedEntries } = await registerToolsFromCatalog([
      "other_server_tool",
      "myremnic_recall",
      "prefix_remnic_recall",
      "remnic",
      "remnic.",
      "remnic_",
      "remnic_!",
      "remnic.recall!",
    ]);
    assert.equal(registeredTools.length, 0);

    const diagnostic = appendedEntries.find((entry) =>
      typeof entry.data === "object" && entry.data !== null && "code" in entry.data &&
      (entry.data as { code: unknown }).code === "MCP_TOOLS_FILTERED"
    );
    assert.ok(diagnostic, "expected an MCP_TOOLS_FILTERED diagnostic entry");
    assert.ok(warnings.some((line) => line.includes("none matched the Remnic namespace")));
  } finally {
    console.warn = originalWarn;
  }
});

test("mixed-shape catalogs dedupe onto one Pi-safe registration per tool", async () => {
  const { registeredTools } = await registerToolsFromCatalog(["remnic.recall", "remnic_recall"]);
  assert.deepEqual(
    registeredTools.map((tool) => tool.name),
    ["remnic_recall"],
  );
});
function baseConfig(): RemnicPiConfig {
  return {
    remnicDaemonUrl: "http://127.0.0.1:4318",
    recallMode: "auto",
    recallTopK: 8,
    recallBudgetChars: 12000,
    recallEnabled: true,
    observeEnabled: true,
    observeSkipExtraction: false,
    compactionEnabled: true,
    mcpToolsEnabled: true,
    statusEnabled: true,
    requestTimeoutMs: 60000,
    startupRequestTimeoutMs: 1000,
    turnRequestTimeoutMs: 20000,
    firstTurnRecallBudgetMs: 1000,
    observeMaxBytes: 102400,
    observeMaxRetries: 2,
    daemonCooldownMs: 5000,
    recallTimeoutThreshold: 7,
    recallTimeoutWindow: 10,
  };
}

function makePiHarness(): {
  pi: PiApi;
  emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
  runCommand: (name: string, args: string, ctx: unknown) => Promise<void>;
} {
  const handlers = new Map<string, TestPiEventHandler[]>();
  const commands = new Map<string, TestPiCommandHandler>();
  const pi: PiApi = {
    on: (event, handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (name, options) => {
      commands.set(name, options.handler);
    },
    registerTool: () => undefined,
    appendEntry: () => undefined,
  };
  return {
    pi,
    emit: async (event, payload, ctx) => {
      let result: unknown;
      for (const handler of handlers.get(event) ?? []) {
        result = await handler(payload, ctx);
      }
      return result;
    },
    runCommand: async (name, args, ctx) => {
      const handler = commands.get(name);
      assert.ok(handler, `missing command ${name}`);
      await handler(args, ctx);
    },
  };
}

/**
 * Poll until `predicate` returns true, failing after `timeoutMs`. Since #3273
 * phase 1 the session_start startup probe (health -> version -> preflight) runs
 * in the BACKGROUND, so tests that assert on its side effects (status label,
 * breaker state, remnic_state entry, notification) must wait for the effect to
 * appear instead of reading it immediately after emitting session_start.
 */
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Yield the event loop enough times for an async chain that only awaits
 * already-resolved promises (the mocked fetch responds on the next microtask)
 * to settle fully. Used for tests whose assertions are NEGATIVE (no entry or
 * notification): there is no positive effect to poll for, so the background
 * startup chain must have run to completion first, otherwise the absence is
 * asserted before the chain could have produced anything.
 */
async function flushBackgroundChains(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function makeStaleCtx(options: {
  sessionId: string;
  cwd?: string;
  entries?: unknown[];
  branch?: unknown[];
}): {
  ctx: unknown;
  markStale: () => void;
  notifications: Array<{ message: string; level: string }>;
  statuses: Array<{ key: string; value: string }>;
} {
  let stale = false;
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string }> = [];
  const assertActive = () => {
    if (stale) {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    }
  };
  const sessionManager = {
    getSessionId: () => options.sessionId,
    getEntries: () => options.entries ?? [],
    getBranch: () => options.branch ?? [],
  };
  const ui = {
    notify(message: string, level: string) {
      notifications.push({ message, level });
    },
    setStatus(key: string, value: string) {
      statuses.push({ key, value });
    },
  };

  return {
    ctx: {
      get cwd() {
        assertActive();
        return options.cwd ?? "/tmp/remnic-pi";
      },
      get hasUI() {
        assertActive();
        return true;
      },
      get ui() {
        assertActive();
        return ui;
      },
      get sessionManager() {
        assertActive();
        return sessionManager;
      },
      compact() {
        assertActive();
      },
    },
    markStale: () => {
      stale = true;
    },
    notifications,
    statuses,
  };
}


test("circuit breaker prevents context recall after a startup health probe timeout (#1626)", async (t) => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  // fetch hangs until the AbortController fires, simulating an unreachable host.
  globalThis.fetch = async (_input, init) => {
    fetchCalls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      startupRequestTimeoutMs: 30,
      daemonCooldownMs: 60000,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "cb-session" },
  };
  const event = { prompt: "any prompt", systemPrompt: "" };

  // First session_start: health probe times out → daemon enters cooldown.
  await emit("session_start", {}, ctx);
  const healthProbeCalls = fetchCalls;
  assert.ok(healthProbeCalls >= 1, "health probe timed out");

  // before_agent_start sees no cached recall (daemon was unreachable at startup).
  assert.equal(await emit("before_agent_start", event, ctx), undefined);

  // Second session_start while breaker is still in cooldown: health probe runs
  // but recall is skipped because isReachable() is false.
  await emit("session_start", {}, ctx);
  const totalCalls = fetchCalls;
  assert.ok(totalCalls > healthProbeCalls, "health probe ran again");

  // before_agent_start still sees no cached recall (breaker prevented the one-shot).
  assert.equal(await emit("before_agent_start", event, ctx), undefined);
});

test("session_shutdown replays the branch even when the daemon breaker is tripped (#1626, review codex)", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<Record<string, any>> = [];
  let call = 0;
  globalThis.fetch = async (input, init) => {
    call += 1;
    if (String(input).endsWith("/engram/v1/observe")) {
      // Fail the ENTIRE turn_end retry chain (1 initial + observeMaxRetries=2
      // retries = 3 calls) so the breaker actually trips; the next observe
      // (shutdown) then succeeds, proving shutdown bypasses the breaker.
      if (call <= 3) {
        throw new Error("The socket connection was closed unexpectedly.");
      }
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      observeOutboxPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-shutdown-breaker-")), "observe-outbox.jsonl"),
    },
  });
  await extension(pi as any);

  const message = { role: "assistant", content: "done", timestamp: 12345 };
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "shutdown-breaker-test",
      getEntries: () => [],
      getBranch: () => [
        { id: "entry-1", message },
        { id: "entry-2", message: { ...message, timestamp: 12346 } },
      ],
    },
  };

  // turn_end observe fails transiently -> breaker tripped; the branch messages
  // are queued durably for replay instead of dropped.
  await emit("turn_end", { message }, ctx);
  assert.equal(observeBodies.length, 0, "turn_end observe failed and recorded nothing");

  // shutdown runs while the breaker is in cooldown; forceAttempt must still
  // replay the branch (the last chance to observe before teardown), and the
  // successful contact then drains what turn_end queued.
  await emit("session_shutdown", {}, ctx);
  assert.equal(observeBodies.length, 2, "shutdown bypassed the breaker, observed the branch, and drained the queue");
  assert.deepEqual(
    observeBodies.map((body) => body.messages.map((m: { rawContent: { timestamp: number } }) => m.rawContent.timestamp)),
    [[12346], [12345]],
    "only the unqueued turn goes live; the failed turn replays once from the queue",
  );
});

test("session_shutdown observe uses the general request budget, not the per-turn budget (review cursor)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      turnRequestTimeoutMs: 30,
      requestTimeoutMs: 150,
      observeOutboxPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-shutdown-budget-")), "observe-outbox.jsonl"),
    },
  });
  await extension(pi as any);

  const stale = makeStaleCtx({
    sessionId: "shutdown-budget-test",
    branch: [{ id: "entry-1", message: { role: "user", content: "x".repeat(50) } }],
  });

  await emit("session_shutdown", {}, stale.ctx);

  // Shutdown replay is teardown (no host handler window), so it must use the
  // general request budget (150ms), NOT the per-turn budget (30ms). The timed
  // out turn is queued durably, and the deferral message embeds the timeout
  // error, which deterministically proves which budget governed the replay.
  const deferral = stale.notifications.find((n) => /queued durably/.test(n.message));
  assert.ok(deferral, "shutdown observe ran, timed out, and queued the turn");
  assert.match(deferral!.message, /timed out after 150ms/);
});

test("retry-budget exhaustion trips the circuit breaker so the next turn cools down (review codex)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly.");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      // Per-turn budget below the first 200ms backoff, so a transient failure
      // exhausts the retry budget and throws the budget-exceeded error.
      turnRequestTimeoutMs: 30,
      observeMaxRetries: 2,
      daemonCooldownMs: 60000,
      observeOutboxPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-retry-budget-")), "observe-outbox.jsonl"),
    },
  });
  await extension(pi as any);

  const message = { role: "assistant", content: "done" };
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "budget-breaker-test", getEntries: () => [], getBranch: () => [] },
  };

  // First turn: transient socket close exhausts the retry budget. The
  // budget-exceeded error must trip the breaker (not fall through silently).
  await emit("turn_end", { message }, ctx);
  const callsAfterFirst = calls;
  assert.ok(callsAfterFirst >= 1, "first turn attempted an observe");

  // Second turn: breaker is in cooldown -> observe is skipped, no new fetch.
  await emit("turn_end", { message }, ctx);
  assert.equal(calls, callsAfterFirst, "breaker skipped the second turn after budget exhaustion");
});

test("isDaemonUnreachableError recognizes both budget-exceeded wordings so the breaker trips (review cursor)", () => {
  // requestWithRetry retry-budget exhaustion:
  assert.ok(
    isDaemonUnreachableError(new Error("Remnic request exceeded the 50ms budget before retry 1 (POST /engram/v1/observe)")),
    "retry-budget exhaustion is unreachable",
  );
  // Multi-chunk observe per-turn budget exhaustion:
  assert.ok(
    isDaemonUnreachableError(new Error("Remnic observe exceeded the per-turn budget of 20ms across 3 chunks (completed 1)")),
    "multi-chunk observe budget exhaustion is unreachable",
  );
  // A semantic HTTP-style error is NOT classified as unreachable:
  assert.ok(!isDaemonUnreachableError(new Error("Internal Server Error")), "HTTP errors stay reachable");
});

test("isDaemonUnreachableError keeps its public unknown input contract (review)", () => {
  // Callers pass an unknown catch variable in without narrowing first
  // (useUnknownInCatchVariables): the classifier must accept it directly.
  let timedOut = false;
  try {
    throw new Error("Remnic request timed out");
  } catch (err) {
    timedOut = isDaemonUnreachableError(err);
  }
  assert.equal(timedOut, true);
  let nonErrorClassified = true;
  try {
    throw "not an error";
  } catch (err) {
    nonErrorClassified = isDaemonUnreachableError(err);
  }
  assert.equal(nonErrorClassified, false);
});

test("an offline startup health probe trips the circuit breaker so the first turn fast-skips (review codex)", async (t) => {
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      // Daemon is offline: a connection-level failure fails fast (live() does not retry).
      throw new Error("The socket connection was closed unexpectedly.");
    }
    // If the breaker let recall through, this would hang until the AbortController fires.
    recallCalls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      turnRequestTimeoutMs: 30,
      daemonCooldownMs: 60000,
    },
  });
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "status-trip-breaker" },
  };
  const event = { prompt: "hi", systemPrompt: "" };

  // 1) session_start health fails because the daemon is offline -> trips the breaker.
  await emit("session_start", {}, ctx);
  // 2) before_agent_start (recall) fast-skips because the breaker is tripped, so the doomed
  //    recall never costs the full turn budget.
  await emit("before_agent_start", event, ctx);
  assert.equal(recallCalls, 0, "recall fast-skipped after the offline startup probe tripped the breaker");
});
test("session_start preserves the recall-disabled status after a successful health probe", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => {
    resetProcessRecallBreakerForTest({
      ...baseConfig(),
      authToken: "test-token",
      recallTimeoutThreshold: 1,
      recallTimeoutWindow: 1,
    });
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      turnRequestTimeoutMs: 2,
      firstTurnRecallBudgetMs: 1000,
      recallTimeoutThreshold: 1,
      recallTimeoutWindow: 1,
    },
  });
  await extension(pi);

  const context = (sessionKey: string) => ({
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => sessionKey },
  });

  await emit("session_start", {}, context("breaker-first"));
  await emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, context("breaker-first"));
  await emit("session_start", {}, context("breaker-second"));

  assert.deepEqual(statuses.at(-1), ["remnic", "Remnic recall paused (timeouts delayed operations; auto-retry after cooldown)"]);
});

test("/remnic-recall bounds retry to the general request budget instead of unbounded retries (review cursor)", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("The socket connection was closed unexpectedly.");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, runCommand } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      requestTimeoutMs: 40,
      observeMaxRetries: 2,
    },
  });
  await extension(pi as any);

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { notify: (m: string, l: string) => notifications.push({ message: m, level: l }) },
    sessionManager: { getSessionId: () => "recall-command-budget" },
  };

  await runCommand("remnic-recall", "any query", ctx);
  // The command passes the general request budget as a shared deadline, so the
  // 40ms budget (below the first 200ms backoff) stops retries after one call
  // instead of looping through the full retry chain unbounded.
  assert.equal(calls, 1, "manual recall did not loop through unbounded retries");
  assert.ok(
    notifications.some((n) => /Remnic command failed/.test(n.message)),
    "command reported the bounded failure",
  );
});

test("a successful /remnic-recall clears a stale circuit breaker (review cursor)", async (t) => {
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/recall")) {
      recallCalls += 1;
    }
    // Manual recall responds OK; automatic context recall hangs until abort.
    if (url.endsWith("/engram/v1/recall") && init?.body && JSON.parse(String(init.body)).query === "manual") {
      return new Response(JSON.stringify({ context: "manual context" }), { status: 200 });
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit, runCommand } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      startupRequestTimeoutMs: 30,
      turnRequestTimeoutMs: 30,
      daemonCooldownMs: 60000,
    },
  });
  // SAFETY: makePiHarness implements every PiApi method the extension uses (on, registerCommand, registerTool, appendEntry).
  await extension(pi as any);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "manual-recall-clears-breaker" },
  };

  // 1) session_start: health probe + namespace preflight time out (30ms each).
  //    `request()` transforms AbortError to `Remnic request timed out after Nms`,
  //    which IS daemon-unreachable (index.ts:828), so the breaker IS tripped.
  await emit("session_start", {}, ctx);
  assert.equal(recallCalls, 0, "no recall at session_start");

  // Let the in-flight startup probe settle before the manual recall: otherwise its
  // unreachable verdict lands during before_agent_start's bounded wait and
  // overrides the manual recall's markReachable.
  await new Promise((resolve) => setTimeout(resolve, 50));

  // 2) Manual recall succeeds → markReachable() on the shared client.
  await runCommand("remnic-recall", "manual", ctx);

  // 3) before_agent_start event: automatic recall fires now that the daemon is reachable.
  //    Count only recall requests so health/preflight noise is excluded.
  const recallCallsBeforeAuto = recallCalls;
  await emit("before_agent_start", { prompt: "auto", systemPrompt: "" }, ctx);
  assert.ok(recallCalls > recallCallsBeforeAuto, "automatic recall ran after manual recall cleared the breaker");
});

test("a successful /remnic-recall is not clobbered by a late startup health unreachable verdict", async (t) => {
  // Deterministic form of the race the breaker-clear test avoids with a 50ms sleep:
  // hold startup /live, succeed /remnic-recall (markReachable), then release /live as
  // unreachable while epoch/liveness stay current. A late applyBreaker must not wipe
  // the fresh manual success — next automatic work must still reach the daemon.
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  let healthStarted = false;
  let healthSettled = false;
  const { promise: healthHeld, resolve: releaseHealth } = Promise.withResolvers<void>();
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      healthStarted = true;
      await healthHeld;
      healthSettled = true;
      throw new Error("The socket connection was closed unexpectedly.");
    }
    if (url.endsWith("/engram/v1/recall")) {
      recallCalls += 1;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.query === "manual") {
        return new Response(JSON.stringify({ context: "manual context" }), { status: 200 });
      }
      return new Response(JSON.stringify({ context: "auto context" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, namespace: "default" }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit, runCommand } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      // Large enough that the deferred hold, not the client AbortController, owns settlement.
      startupRequestTimeoutMs: 60_000,
      daemonCooldownMs: 60_000,
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "manual-beats-late-startup-health" },
  };

  await emit("session_start", {}, ctx);
  await waitFor(() => healthStarted, "startup health request is held in flight");

  await runCommand("remnic-recall", "manual", ctx);
  assert.ok(recallCalls >= 1, "manual recall reached the daemon and markReachable ran");
  assert.equal(healthSettled, false, "startup health is still held after manual success");

  releaseHealth();
  await waitFor(() => healthSettled, "startup health settles unreachable after manual success");
  await flushBackgroundChains();

  const recallCallsBeforeAuto = recallCalls;
  await emit("before_agent_start", { prompt: "auto", systemPrompt: "" }, ctx);
  assert.ok(
    recallCalls > recallCallsBeforeAuto,
    "automatic recall still runs after a late startup health unreachable; manual markReachable must not be clobbered",
  );
});


test("session_start returns without awaiting a slow startup probe (#3273 phase 1)", async (t) => {
  const originalFetch = globalThis.fetch;
  let probeResolved = false;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      await new Promise((r) => setTimeout(r, 150));
      probeResolved = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, namespace: "default" }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const statuses: Array<[string, string]> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      startupRequestTimeoutMs: 2000,
    },
  });
  await extension(pi);

  const startedAt = Date.now();
  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]) },
    sessionManager: { getSessionId: () => "nonblocking-startup-probe" },
  });
  const handlerReturnedMs = Date.now() - startedAt;

  assert.ok(handlerReturnedMs < 100, `session_start returned in ${handlerReturnedMs}ms (expected well under the 150ms probe)`);
  assert.equal(probeResolved, false, "the probe had not yet resolved when session_start returned");
  assert.equal(statuses.length, 0, "no status is written until the background probe settles");

  await waitFor(() => probeResolved && statuses.length > 0, "background probe settles and sets the status");
  assert.deepEqual(statuses.at(-1), ["remnic", "Remnic ready"]);
});

test("before_agent_start awaits the in-flight startup probe before a first-turn recall (#3273 phase 1)", async (t) => {
  const originalFetch = globalThis.fetch;
  let probeResolvedAt: number | null = null;
  let recallIssuedAt: number | null = null;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      // Slow daemon probe: resolves after 40ms (well within the 2000ms startup budget).
      await new Promise((r) => setTimeout(r, 40));
      probeResolvedAt = Date.now();
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/engram/v1/recall")) {
      recallIssuedAt = Date.now();
      return new Response(JSON.stringify({ context: "late recall" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, namespace: "default" }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      startupRequestTimeoutMs: 2000,
      turnRequestTimeoutMs: 20000,
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "waits-for-inflight-probe" },
  };

  await emit("session_start", {}, ctx);
  assert.equal(probeResolvedAt, null, "the startup probe is still in flight right after session_start returns");

  // emit resolves the handler's return value: the injected { systemPrompt } (or undefined).
  // SAFETY: before_agent_start returns { systemPrompt } when recall injects context; assertion below reads only that field.
  const result = await emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx) as { systemPrompt?: string };

  assert.ok(probeResolvedAt !== null, "the startup probe resolved");
  assert.ok(recallIssuedAt !== null, "the first-turn recall was issued");
  assert.ok(recallIssuedAt >= probeResolvedAt, "the recall was issued only after the startup probe settled");
  assert.ok(result?.systemPrompt?.includes("late recall"), "context is injected once the probe has settled");
});

test("before_agent_start bounds its startup-probe wait to the smaller of the startup and turn budgets (#3273 phase 1)", async (t) => {
  const originalFetch = globalThis.fetch;
  let recallCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/recall")) recallCalls += 1;
    // Both the probe and any recall hang until their AbortController fires.
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      // Startup budget (1000ms) far exceeds the turn budget (30ms): the wait caps at the turn budget.
      startupRequestTimeoutMs: 1000,
      turnRequestTimeoutMs: 30,
      daemonCooldownMs: 60000,
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "bounded-probe-wait" },
  };

  await emit("session_start", {}, ctx);
  const startedAt = Date.now();
  await emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx);
  const elapsed = Date.now() - startedAt;

  // Total is ~60ms (bounded probe wait + recall, each 30ms), not the 1000ms an unbounded wait would cost.
  assert.ok(elapsed < 500, `before_agent_start took ${elapsed}ms, bounded by the 30ms turn budget (not the 1000ms startup budget)`);
  assert.ok(recallCalls >= 1, "the recall path still runs once the bounded probe wait elapses");
});

test("observe-only first turn joins the in-flight startup probe and replays once at shutdown after cooldown", async (t) => {
  const originalFetch = globalThis.fetch;
  const posts: Array<{ idempotencyKey: string; messages: Array<{ rawContent: unknown }> }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      // Still deciding when the first observe fires, then the daemon answers down.
      await new Promise((r) => setTimeout(r, 40));
      throw new Error("The socket connection was closed unexpectedly.");
    }
    if (url.endsWith("/engram/v1/observe")) posts.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ok: true, namespace: "default" }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      startupRequestTimeoutMs: 2000,
      turnRequestTimeoutMs: 20000,
      daemonCooldownMs: 60000,
      observeOutboxPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-joins-probe-")), "observe-outbox.jsonl"),
    },
  });
  await extension(pi);

  const message = { role: "user", content: "hello", timestamp: 12345 };
  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: {
      getSessionId: () => "observe-joins-probe",
      getBranch: () => [{ id: "entry-1", message: { ...message } }],
    },
  };

  await emit("session_start", {}, ctx);
  const startedAt = Date.now();
  // The first message_end fires while the startup probe is still in flight.
  await emit("message_end", { message }, ctx);
  const elapsed = Date.now() - startedAt;

  // Observe joined the probe (bounded) and, finding the daemon unreachable, skipped the
  // doomed call instead of burning the full turn budget on it.
  assert.equal(posts.length, 0, "the unreachable verdict prevented the doomed first-turn observe");
  assert.ok(elapsed < 1000, `the observe decided in ${elapsed}ms once the probe settled, not after the full turn budget`);

  await emit("session_shutdown", {}, ctx);
  assert.equal(posts.length, 1, "shutdown must not send an enriched copy under a second key");
  assert.ok(posts[0].idempotencyKey);
  assert.deepEqual(posts[0].messages.map((m) => m.rawContent), [message], "only the original queued body drains");
});

test("a superseded startup probe cannot trip the breaker or override a newer success", async (t) => {
  const originalFetch = globalThis.fetch;
  const statuses: Array<[string, string]> = [];
  const entries: unknown[] = [];
  let liveCall = 0;
  let firstProbeSettled = false;
  let observeCalls = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      liveCall += 1;
      // The first probe is slow and fails (daemon briefly down); the second succeeds.
      if (liveCall === 1) {
        await new Promise((r) => setTimeout(r, 60));
        firstProbeSettled = true;
        throw new Error("The socket connection was closed unexpectedly.");
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "writable", namespace: "default" }), { status: 200 });
    }
    if (url.endsWith("/engram/v1/observe")) { observeCalls += 1; return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
    return new Response(JSON.stringify({ result: {} }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  pi.appendEntry = (_type, data) => { entries.push(data); };
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60000,
      observeOutboxPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-superseded-probe-")), "observe-outbox.jsonl"),
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "superseded-probe" },
  };

  // Two session_starts: the second probe supersedes the still-running first.
  await emit("session_start", {}, ctx);
  await emit("session_start", {}, ctx);
  // Let the slow (stale) first chain finish settling so it can (wrongly) publish if unguarded.
  await waitFor(() => firstProbeSettled, "the stale first probe settles");
  await flushBackgroundChains();

  // The newer (second) probe succeeded, so it owns the status and the preflight entry.
  assert.deepEqual(statuses.at(-1), ["remnic", "Remnic ready"], "the newer success owns the status");
  assert.equal(entries.filter((e: any) => e?.code === "NAMESPACE_OK").length, 1, "only the current probe published the preflight entry");

  // The stale probe's failure must not have tripped the breaker: a live observe still reaches the daemon.
  await emit("turn_end", { message: { role: "user", content: "after probes" } }, ctx);
  assert.ok(observeCalls >= 1, "the breaker stayed reachable, so the observe reached the daemon");
});

test("session_shutdown before a slow probe settles suppresses its status and preflight publication", async (t) => {
  const originalFetch = globalThis.fetch;
  const statuses: Array<[string, string]> = [];
  const entries: unknown[] = [];
  let liveResolved = false;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      // The probe is slow; it settles only after the session has already shut down.
      await new Promise((r) => setTimeout(r, 50));
      liveResolved = true;
      throw new Error("The socket connection was closed unexpectedly.");
    }
    if (url.includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, status: "writable", namespace: "default" }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  pi.appendEntry = (_type, data) => { entries.push(data); };
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60000,
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: (key: string, value: string) => statuses.push([key, value]), notify: () => {} },
    sessionManager: { getSessionId: () => "shutdown-during-probe" },
  };

  await emit("session_start", {}, ctx);
  assert.equal(liveResolved, false, "the probe was still in flight at shutdown");
  await emit("session_shutdown", {}, ctx);

  // Let the (now stale) probe settle and its chain finish, then assert it published nothing.
  await waitFor(() => liveResolved, "the slow probe settles");
  await flushBackgroundChains();
  assert.equal(statuses.length, 0, "no status was written after the session shut down");
  assert.equal(entries.filter((e: any) => e?.code === "NAMESPACE_OK").length, 0, "no preflight entry was published after the session shut down");
});

test("a preflight response released after session_shutdown publishes no entry or notification (review round 2)", async (t) => {
  const originalFetch = globalThis.fetch;
  const notifications: Array<{ message: string; level: string }> = [];
  const entries: unknown[] = [];
  let namespaceRequestStarted = false;
  let releaseNamespace: (() => void) | undefined;
  const namespaceHeld = new Promise<void>((resolve) => { releaseNamespace = resolve; });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/engram/v1/namespace/writable")) {
      // Hold the preflight answer until the test releases it, after shutdown.
      namespaceRequestStarted = true;
      await namespaceHeld;
      return new Response(JSON.stringify({ ok: false, reason: "not_writable", namespace: "default" }), { status: 200 });
    }
    return new Response(JSON.stringify({ result: {} }), { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const { pi, emit } = makePiHarness();
  pi.appendEntry = (_type, data) => { entries.push(data); };
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: true,
      daemonCooldownMs: 60000,
    },
  });
  await extension(pi);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "stale-preflight" },
  };

  await emit("session_start", {}, ctx);
  // Health and version have settled; the namespace request is in flight and held.
  await waitFor(() => namespaceRequestStarted, "the namespace preflight request is in flight");
  await emit("session_shutdown", {}, ctx);
  releaseNamespace?.();

  // The chain is stale by the time the answer arrives: neither the persistent
  // entry nor the error notification of the late not-writable verdict may land.
  await flushBackgroundChains();
  assert.ok(
    !entries.some((e: any) => e?.code === "NAMESPACE_OK" || e?.code === "NAMESPACE_NOT_WRITABLE"),
    "no preflight entry was published after the session shut down",
  );
  assert.equal(notifications.length, 0, "no notification was published after the session shut down");
});

test("session_start preflight surfaces a loud persistent remnic_state error when the namespace is not writable", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: false, reason: "not_writable", namespace: "default" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const notifications: Array<{ message: string; level: string }> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "default",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "preflight-bad", getEntries: () => [] },
  });

  // Preflight runs in the background; wait for its error entry before asserting on it.
  await waitFor(() => entries.some((e) => e.type === "remnic_state" && e.data.level === "error"), "persistent not-writable error entry");
  const errorEntry = entries.find((e) => e.type === "remnic_state" && e.data.level === "error");
  assert.ok(errorEntry, "expected a persistent remnic_state error entry");
  assert.equal(errorEntry?.data.code, "NAMESPACE_NOT_WRITABLE");
  assert.equal(errorEntry?.data.persistent, true);
  assert.equal(errorEntry?.data.namespace, "default");
  assert.ok(notifications.some((n) => n.level === "error"), "expected a loud error notification");
});

test("session_start preflight stays silent when the namespace is writable", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: true, namespace: "team-x" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const notifications: Array<{ message: string; level: string }> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "team-x",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "preflight-ok", getEntries: () => [] },
  });

  // Wait for NAMESPACE_OK so the negative assertions below run after the chain, not vacuously before it.
  await waitFor(() => entries.some((e) => e.data.code === "NAMESPACE_OK"), "NAMESPACE_OK entry after a writable preflight");
  assert.equal(entries.some((e) => e.type === "remnic_state" && e.data.level === "error"), false);
  assert.equal(notifications.some((n) => n.level === "error"), false);
});

test("session_start preflight does not cry wolf when the daemon is unreachable", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      throw new Error("ECONNREFUSED");
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const notifications: Array<{ message: string; level: string }> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "default",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "preflight-down", getEntries: () => [] },
  });

  // Indeterminate (transport failure) writes nothing to poll; flush so the no-error assertion is not vacuous.
  await flushBackgroundChains();
  assert.equal(entries.some((e) => e.type === "remnic_state" && e.data.level === "error"), false);
  assert.equal(notifications.some((n) => n.level === "error"), false);
});

test("session_start preflight is skipped without an auth token", async (t) => {
  const originalFetch = globalThis.fetch;
  let hitWritable = false;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) hitWritable = true;
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      namespace: "default",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "preflight-noauth", getEntries: () => [] },
  });

  // No token → preflight skipped; flush the background chain before asserting the skip.
  await flushBackgroundChains();
  assert.equal(hitWritable, false);
  assert.equal(entries.some((e) => e.type === "remnic_state" && e.data.level === "error"), false);
});

test("session_start preflight self-heals: emits a resolved signal once the namespace becomes writable", async (t) => {
  const originalFetch = globalThis.fetch;
  let writable = false;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return writable
        ? new Response(JSON.stringify({ ok: true, namespace: "default" }), { status: 200 })
        : new Response(JSON.stringify({ ok: false, reason: "not_writable", namespace: "default" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const notifications: Array<{ message: string; level: string }> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "default",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "preflight-heal", getEntries: () => [] },
  };

  // First session: namespace not writable → loud error entry + notification.
  await emit("session_start", {}, ctx);
  await waitFor(() => entries.some((e) => e.data.code === "NAMESPACE_NOT_WRITABLE"), "initial not-writable error entry");
  assert.ok(entries.some((e) => e.data.code === "NAMESPACE_NOT_WRITABLE"), "expected an initial error entry");
  assert.ok(notifications.some((n) => n.level === "error"), "expected an initial error notification");
  const errorNotifsAfterFail = notifications.filter((n) => n.level === "error").length;

  // Config fixed; next session: writable → an authoritative NAMESPACE_OK entry
  // is recorded (so the latest state survives a restart), the loud error stops,
  // and there is no success-notify spam.
  writable = true;
  await emit("session_start", {}, ctx);
  await waitFor(() => entries.some((e) => e.data.code === "NAMESPACE_OK"), "NAMESPACE_OK entry once the namespace is writable");
  assert.ok(entries.some((e) => e.data.code === "NAMESPACE_OK"), "expected an authoritative resolved entry once writable");
  assert.equal(
    notifications.filter((n) => n.level === "error").length,
    errorNotifsAfterFail,
    "the loud error notification must stop once the namespace is writable",
  );
  assert.equal(notifications.some((n) => n.level === "success"), false, "healthy sessions must not emit success-notify spam");
});

test("session_start preflight treats a malformed denial as indeterminate (no false alarm)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      // ok:false but missing the reason/namespace contract → must NOT alarm.
      return new Response(JSON.stringify({ ok: false }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const notifications: Array<{ message: string; level: string }> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "default",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "preflight-malformed", getEntries: () => [] },
  });

  // Malformed denial → indeterminate, nothing recorded; flush so the no-alarm assertions are not vacuous.
  await flushBackgroundChains();
  assert.equal(entries.some((e) => e.data.code === "NAMESPACE_NOT_WRITABLE"), false);
  assert.equal(notifications.some((n) => n.level === "error"), false);
});

test("session_start trips the circuit breaker on an offline daemon even when statusEnabled is false", async (t) => {
  const originalFetch = globalThis.fetch;
  let nonHealthCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/engram/v1/live")) {
      throw new Error("The socket connection was closed unexpectedly.");
    }
    // Preflight or recall would land here; if the breaker let either through it
    // would hang until its AbortController fires.
    nonHealthCalls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
      );
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "default",
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
      turnRequestTimeoutMs: 30,
      daemonCooldownMs: 60000,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  const ctx = {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "status-off-breaker" },
  };
  // Health fails at session_start → breaker trips despite statusEnabled=false;
  // the preflight then fast-skips (indeterminate) instead of fetching.
  await emit("session_start", {}, ctx);
  // The live recall hook fast-skips because the breaker is tripped.
  await emit("before_agent_start", { prompt: "hi", systemPrompt: "" }, ctx);
  assert.equal(nonHealthCalls, 0, "an offline probe must trip the breaker even with the status UI disabled");
});

test("session_start preflight treats a malformed writable answer as indeterminate", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      // ok:true but missing the namespace → malformed, must not be trusted.
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const entries: Array<{ type: string; data: Record<string, unknown> }> = [];
  pi.appendEntry = (type: string, data: unknown) => entries.push({ type, data: (data ?? {}) as Record<string, unknown> });
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "default",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: { getSessionId: () => "preflight-malformed-ok", getEntries: () => [] },
  });

  // Indeterminate records no state entry; flush so the absence is not vacuous.
  await flushBackgroundChains();
  assert.equal(entries.some((e) => e.type === "remnic_state" && (e.data.code === "NAMESPACE_OK" || e.data.code === "NAMESPACE_NOT_WRITABLE")), false);
});

test("session_start preflight tailors the remediation text for an unsupported (namespaces-disabled) reason", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/engram/v1/namespace/writable")) {
      return new Response(JSON.stringify({ ok: false, reason: "unsupported", namespace: "team-x" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const notifications: Array<{ message: string; level: string }> = [];
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      namespace: "team-x",
      recallEnabled: false,
      observeEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  await extension(pi as unknown as Parameters<typeof extension>[0]);

  await emit("session_start", {}, {
    cwd: "/tmp/remnic-pi",
    ui: { setStatus: () => {}, notify: (message: string, level: string) => notifications.push({ message, level }) },
    sessionManager: { getSessionId: () => "preflight-unsupported", getEntries: () => [] },
  });

  // The error notification is emitted by the background preflight.
  await waitFor(() => notifications.some((n) => n.level === "error"), "unsupported-namespace error notification");
  const err = notifications.find((n) => n.level === "error");
  assert.ok(err, "expected an error notification");
  assert.match(err?.message ?? "", /namespaces disabled/);
  assert.doesNotMatch(err?.message ?? "", /namespacePolicies entry/);
});

test("session_start warns once on plugin/daemon version mismatch without blocking recall", async (t) => {
  const packageVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const warnings: string[] = [];
  const methods: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/mcp")) {
      const body = JSON.parse(String(init?.body));
      methods.push(body.method);
      assert.equal(body.params.clientInfo.version, packageVersion);
      return Response.json({ result: { serverInfo: { name: "remnic", version: "0.0.1" } } });
    }
    if (url.endsWith("/recall")) return Response.json({ context: "recall still works" });
    return Response.json({ ok: true, namespace: "default" });
  });
  const { pi, emit } = makePiHarness();
  await createRemnicPiExtension({ config: {
    ...baseConfig(), authToken: "test-token", statusEnabled: false, mcpToolsEnabled: false,
  } })(pi);
  const ctx = { cwd: "/tmp/pi-version-test", sessionManager: { getSessionId: () => "version-mismatch" } };
  await emit("session_start", {}, ctx);
  await emit("session_start", {}, ctx);
  // The version check runs once in the background (the second chain is guarded) and warns once.
  await flushBackgroundChains();
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(packageVersion));
  assert.match(warnings[0], /0\.0\.1/);
  assert.doesNotMatch(warnings[0], /[\r\n]/);
  assert.deepEqual(methods, ["initialize"], "version check runs once even when MCP tools/status are disabled");
  const result = await emit("before_agent_start", { prompt: "query", systemPrompt: "" }, ctx) as { systemPrompt: string };
  assert.match(result.systemPrompt, /recall still works/);
});

for (const scenario of ["matching", "missing", "invalid", "unavailable"] as const) {
  test(`session_start version check tolerates ${scenario} daemon version`, async (t) => {
    const packageVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    const warnings: string[] = [];
    let initializes = 0;
    t.mock.method(console, "warn", (message: string) => warnings.push(message));
    t.mock.method(globalThis, "fetch", async (input: unknown) => {
      if (String(input).endsWith("/mcp")) {
        initializes++;
        if (scenario === "unavailable") throw new Error("fetch failed");
        const version = scenario === "matching" ? packageVersion : scenario === "invalid" ? "bad\nversion" : undefined;
        return Response.json({ result: { serverInfo: { name: "remnic", version } } });
      }
      return Response.json({ ok: true, namespace: "default" });
    });
    const { pi, emit } = makePiHarness();
    await createRemnicPiExtension({ config: {
      ...baseConfig(), authToken: "test-token", statusEnabled: false, mcpToolsEnabled: false,
    } })(pi);
    await emit("session_start", {}, {
      cwd: "/tmp/pi-version-test", sessionManager: { getSessionId: () => `version-${scenario}` },
    });
    // The version check runs in the background; wait for the single initialize before asserting.
    await waitFor(() => initializes >= 1, "daemon version initialize completed");
    assert.equal(initializes, 1);
    assert.deepEqual(warnings, []);
  });
}

/**
 * Mirrors omp 18.x: action methods such as appendEntry throw
 * ExtensionRuntimeNotInitializedError while the extension factory is loading,
 * and the runtime goes live before the first session_start fires.
 */
async function loadLikeOmp(
  extension: (pi: PiApi) => Promise<void>,
  pi: Omit<PiApi, "on"> & { on?: PiApi["on"] },
): Promise<void> {
  let loading = true;
  const sessionStart: TestPiEventHandler[] = [];
  const wrapped: PiApi = {
    ...pi,
    on: (event, handler) => {
      if (event === "session_start") sessionStart.push(handler);
      pi.on?.(event, handler);
    },
    appendEntry: (type, data) => {
      if (loading) {
        throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
      }
      pi.appendEntry(type, data);
    },
  };
  await extension(wrapped);
  loading = false;
  for (const handler of sessionStart) await handler({}, undefined);
}

test("load phase makes no action-method calls; load-time warnings flush on session_start (COS-487)", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/mcp")) {
      return new Response("<html><body><h1>503 Service Unavailable</h1></body></html>", { status: 503 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const entries: Array<[string, unknown]> = [];
  let loadCalls = 0;
  let loading = true;
  const handlers: TestPiEventHandler[] = [];
  const extension = createRemnicPiExtension({
    config: { ...baseConfig(), authToken: "test-token", statusEnabled: false, startupRequestTimeoutMs: 1_000 },
  });
  await extension({
    on: (event, handler) => {
      if (event === "session_start") handlers.push(handler);
    },
    registerCommand: () => undefined,
    registerTool: () => undefined,
    appendEntry: (type, data) => {
      if (loading) loadCalls += 1;
      entries.push([type, data]);
    },
  });
  assert.equal(loadCalls, 0, "appendEntry must not be called while the extension is loading");
  assert.equal(entries.length, 0);
  loading = false;
  for (const handler of handlers) await handler({}, undefined);
  assert.ok(
    JSON.stringify(entries).includes('"code":"MCP_TOOLS_LIST_FAILED"'),
    "the deferred MCP_TOOLS_LIST_FAILED entry must be recorded once the runtime is live",
  );
});

test("a throwing deferred appendEntry does not break session_start and later entries still record (COS-487)", async (t) => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  t.after(() => {
    console.warn = originalWarn;
  });
  const recorded: string[] = [];
  let failNext = true;
  const queue = createLoadPhaseEntryQueue({
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: () => undefined,
    appendEntry: (type: string) => {
      if (failNext) {
        failNext = false;
        throw new Error("boom");
      }
      recorded.push(type);
    },
  });
  queue.append("first", { level: "warning", code: "MCP_TOOLS_LIST_FAILED", message: "a" });
  queue.append("second", { level: "warning", code: "MCP_TOOLS_FILTERED", message: "b" });
  queue.markLoaded();
  assert.deepEqual(recorded, [], "nothing is written before the flush");
  assert.doesNotThrow(() => queue.flush());
  assert.deepEqual(recorded, ["second"], "a failed entry must not block the rest of the queue");
  assert.ok(warnings.some((line) => line.includes("deferred state entry dropped: boom")));
  queue.append("third", { level: "info", code: "NAMESPACE_OK", message: "c" });
  assert.deepEqual(recorded, ["second", "third"], "post-load entries go straight through");
});

test("createRemnicPiExtension applies cleartext gate to options.config (rejection)", () => {
  const config: RemnicPiConfig = {
    ...DEFAULT_CONFIG,
    authToken: "tok",
    remnicDaemonUrl: "http://192.168.1.10:4318",
    observeEnabled: false,
    mcpToolsEnabled: false,
  };
  assert.throws(
    () => createRemnicPiExtension({ config, env: {} }),
    /REMNIC_MCP_ALLOW_CLEARTEXT_HTTP/,
  );
});

test("createRemnicPiExtension applies cleartext gate to options.config (opt-in warns, loopback passes)", () => {
  const config: RemnicPiConfig = {
    ...DEFAULT_CONFIG,
    authToken: "tok",
    observeEnabled: false,
    mcpToolsEnabled: false,
  };
  const warnings: string[] = [];
  const origWrite = process.stderr.write;
  // SAFETY: captureWrite matches the (string|Uint8Array, encoding?, cb?) => boolean
  // overload shape process.stderr.write is invoked with in applyCleartextHttpGate;
  // calls with other overload forms still land in warnings and return true.
  process.stderr.write = ((chunk: Uint8Array | string) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    // Explicit opt-in via injected env proceeds with a warning.
    const ext = createRemnicPiExtension({
      config: { ...config, remnicDaemonUrl: "http://192.168.1.10:4318" },
      env: { REMNIC_MCP_ALLOW_CLEARTEXT_HTTP: "1" },
    });
    assert.ok(ext);
    // Loopback http needs no opt-in.
    const loopback = createRemnicPiExtension({
      config: { ...config, remnicDaemonUrl: "http://127.0.0.1:4318" },
      env: {},
    });
    assert.ok(loopback);
  } finally {
    process.stderr.write = origWrite;
  }
  resetProcessRecallBreakerForTest(config);
  resetProcessRecallBreakerForTest({ ...config, remnicDaemonUrl: "http://192.168.1.10:4318" });
  assert.match(warnings.join(""), /cleartext/);
});

test("createRemnicPiExtension rejects malformed direct-config daemon URLs before the gate", () => {
  const config: RemnicPiConfig = {
    ...DEFAULT_CONFIG,
    authToken: "tok",
    remnicDaemonUrl: "http:",
    observeEnabled: false,
    mcpToolsEnabled: false,
  };
  assert.throws(
    () => createRemnicPiExtension({ config, env: {} }),
    /expected an http or https URL/,
  );
});

test("session_shutdown replays only the unobserved tail of a huge branch without re-parsing observed messages (#14859)", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<{ messages?: Array<{ content?: string }> }> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  // SAFETY: the harness implements the PiApi surface the extension uses.
  await extension(pi as any);

  const OBSERVED = 400;
  const TAIL = 3;
  let observedReads = 0;
  const branch: Array<{ id: string; message: { role: string; content: string } }> = [];
  for (let i = 0; i < OBSERVED; i++) {
    const text = `observed turn ${i}`;
    const message = {
      get role() {
        observedReads += 1;
        return "assistant";
      },
      get content() {
        observedReads += 1;
        return text;
      },
    };
    branch.push({ id: `entry-${i}`, message });
  }
  for (let i = 0; i < TAIL; i++) {
    branch.push({ id: `tail-${i}`, message: { role: "user", content: `unseen ${i}` } });
  }
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "shutdown-delta-cursor-test",
      getEntries: () => [],
      getBranch: () => branch,
    },
  };

  for (let i = 0; i < OBSERVED; i++) {
    await emit("turn_end", { message: branch[i].message }, ctx);
  }
  observeBodies.length = 0;
  const readsAfterTurns = observedReads;

  await emit("session_shutdown", {}, ctx);

  // O(1) delta cursor: not a single observed message was touched again — the
  // pre-fix scan re-parsed every branch entry here.
  assert.equal(observedReads, readsAfterTurns);
  assert.equal(observeBodies.length, 1);
  const sentContents = (observeBodies[0].messages ?? []).map((m) => m.content);
  assert.deepEqual(sentContents, ["unseen 0", "unseen 1", "unseen 2"]);
});

test("collectUnobservedBranchMessages skips more than 2000 observed raws through the uncapped cursor (#14859)", async () => {
  const { collectUnobservedBranchMessages, rememberLiveObservedRawMessage } = await import("./observe-flow.js");
  const OBSERVED = 2100;
  let observedReads = 0;
  const branch: Array<{ id: string; message: { role: string; content: string } }> = [];
  const cursor = new Map<object, import("./observe-flow.js").RawObservation>();
  for (let i = 0; i < OBSERVED; i++) {
    const message = {
      get role() {
        observedReads += 1;
        return "assistant";
      },
      get content() {
        observedReads += 1;
        return `observed ${i}`;
      },
    };
    rememberLiveObservedRawMessage(cursor, message);
    branch.push({ id: `entry-${i}`, message });
  }
  branch.push({ id: "tail-0", message: { role: "user", content: "unseen" } });

  const unobserved = await collectUnobservedBranchMessages("k", branch, {
    enrich: (entry: any) => entry.message,
    liveObservedReplayKeys: new Map<string, number>(),
    liveObservedRawMessages: cursor,
  });
  assert.deepEqual(unobserved, [{ role: "user", content: "unseen" }]);
  assert.equal(observedReads, 0);
  assert.equal(cursor.size, 0);
});

test("collectUnobservedBranchMessages yields to the event loop inside its sync budget (#14859)", async () => {
  const { collectUnobservedBranchMessages } = await import("./observe-flow.js");
  const branch = Array.from({ length: 64 }, (_, i) => ({ id: `e-${i}`, message: { role: "user", content: `m${i}` } }));
  let interleaved = false;
  const pending = collectUnobservedBranchMessages("k", branch, {
    enrich: (entry: any) => entry.message,
    liveObservedReplayKeys: new Map<string, number>(),
    syncBudgetMs: 0,
  });
  setImmediate(() => {
    interleaved = true;
  });
  const unobserved = await pending;
  assert.equal(interleaved, true);
  assert.equal(unobserved.length, 64);
});

test("an identity-cursor hit also spends the replay key, so one live observation suppresses exactly one branch entry", async () => {
  const { collectUnobservedBranchMessages, liveReplayKey, rememberLiveObservedRawMessage, rememberLiveObservedReplayKey } =
    await import("./observe-flow.js");
  const { toObserveMessage } = await import("./messages.js");

  // One live delivery of rawA left a key credit and an identity slot carrying it.
  const rawA = { role: "user", content: "same text" };
  const keys = new Map<string, number>();
  const raws = new Map<object, import("./observe-flow.js").RawObservation>();
  const parsed = toObserveMessage(rawA)!;
  const key = liveReplayKey(parsed, "k");
  rememberLiveObservedReplayKey(keys, key);
  rememberLiveObservedRawMessage(raws, rawA, key);

  // rawB is a distinct object with identical content — a second, real branch
  // entry that must NOT inherit rawA's suppression.
  const rawB = { role: "user", content: "same text" };
  const unobserved = await collectUnobservedBranchMessages("k", [{ id: "a", message: rawA }, { id: "b", message: rawB }], {
    enrich: (entry: any) => entry.message,
    liveObservedReplayKeys: keys,
    liveObservedRawMessages: raws,
  });
  assert.deepEqual(unobserved, [rawB], "the lookalike survives once the credit is spent");
});

test("an undelivered earlier lookalike keeps its send when a later entry was delivered live (review)", async () => {
  const { collectUnobservedBranchMessages, liveReplayKey, rememberLiveObservedRawMessage, rememberLiveObservedReplayKey } =
    await import("./observe-flow.js");
  const { toObserveMessage } = await import("./messages.js");

  // rawY was delivered live (identity slot + replay credit K). rawX sits
  // earlier in the branch, was never observed, and has the same content —
  // the replay pass must not spend Y's credit on X.
  const rawX = { role: "user", content: "same text" };
  const rawY = { role: "user", content: "same text" };
  const keys = new Map<string, number>();
  const raws = new Map<object, import("./observe-flow.js").RawObservation>();
  const parsed = toObserveMessage(rawY)!;
  const key = liveReplayKey(parsed, "k");
  rememberLiveObservedReplayKey(keys, key);
  rememberLiveObservedRawMessage(raws, rawY, key);

  const unobserved = await collectUnobservedBranchMessages("k", [{ id: "x", message: rawX }, { id: "y", message: rawY }], {
    enrich: (entry: any) => entry.message,
    liveObservedReplayKeys: keys,
    liveObservedRawMessages: raws,
  });
  assert.deepEqual(unobserved, [rawX], "the undelivered lookalike is sent; only the delivered entry is suppressed");
});

test("collectUnobservedBranchMessages yields on every-skipped scans too (review)", async () => {
  const { collectUnobservedBranchMessages, rememberLiveObservedRawMessage } = await import("./observe-flow.js");

  const raw = { role: "user", content: "x" };
  const raws = new Map<object, import("./observe-flow.js").RawObservation>();
  for (let i = 0; i < 64; i += 1) rememberLiveObservedRawMessage(raws, raw);
  const branch = Array.from({ length: 64 }, () => ({ message: raw }));

  let interleaved = false;
  const pending = collectUnobservedBranchMessages("k", branch, {
    enrich: (entry: any) => entry.message,
    liveObservedReplayKeys: new Map<string, number>(),
    liveObservedRawMessages: raws,
    syncBudgetMs: 0,
  });
  setImmediate(() => {
    interleaved = true;
  });
  const unobserved = await pending;
  assert.equal(interleaved, true, "identity-skip iterations still surrender the event loop");
  assert.equal(unobserved.length, 0);
});

test("session_before_compact keeps the weak identity cursor; retained entries stay suppressed without a re-parse (review)", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<{ messages?: Array<{ content?: string }> }> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  // SAFETY: the harness implements the PiApi surface the extension uses.
  await extension(pi as any);

  let observedReads = 0;
  const observed = Array.from({ length: 4 }, (_, i) => ({
    get role() {
      observedReads += 1;
      return "assistant";
    },
    get content() {
      observedReads += 1;
      return `observed ${i}`;
    },
  }));
  const branch = [
    ...observed.map((message, i) => ({ id: `e-${i}`, message })),
    { id: "tail-0", message: { role: "user", content: "unseen" } },
  ];
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "compact-cursor-test",
      getEntries: () => [],
      getBranch: () => branch,
    },
  };

  for (const message of observed) {
    await emit("turn_end", { message }, ctx);
  }
  const readsAfterTurns = observedReads;
  observeBodies.length = 0;

  await emit("session_before_compact", { preparation: {} }, ctx);
  await emit("session_shutdown", {}, ctx);

  // The weak-keyed cursor survives the hook: delivered objects keep O(1)
  // identity coverage (no re-parse) and only the undelivered tail sends.
  assert.equal(observedReads, readsAfterTurns, "identity coverage survived compaction prep — no re-parse");
  assert.equal(observeBodies.length, 1);
  const sentContents = (observeBodies[0].messages ?? []).map((m) => m.content);
  assert.deepEqual(sentContents, ["unseen"]);
});

test("session_before_compact with compaction disabled still protects a same-text undelivered entry (wB review)", async (t) => {
  const originalFetch = globalThis.fetch;
  const observeBodies: Array<{ messages?: Array<{ content?: string; rawContent?: { id?: string } }> }> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/engram/v1/observe")) {
      observeBodies.push(JSON.parse(String(init?.body ?? "{}")));
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { pi, emit } = makePiHarness();
  const extension = createRemnicPiExtension({
    config: {
      ...baseConfig(),
      authToken: "test-token",
      recallEnabled: false,
      compactionEnabled: false,
      mcpToolsEnabled: false,
      statusEnabled: false,
    },
  });
  // SAFETY: the harness implements the PiApi surface the extension uses.
  await extension(pi as any);

  // Branch [X, Y] carries identical user text. Only Y was delivered live, so
  // Y holds the identity slot + the single replay credit. A before_compact
  // hook that wiped the cursor would let X consume Y's credit and lose X.
  // Distinct message ids keep the observedHash dedupe from collapsing X and
  // Y, so the shutdown send must name X (content alone cannot tell them apart).
  const rawX = { role: "user", content: "same text", id: "x" };
  const rawY = { role: "user", content: "same text", id: "y" };
  const branch = [
    { id: "x", message: rawX },
    { id: "y", message: rawY },
  ];
  const ctx = {
    cwd: "/tmp/remnic-pi",
    sessionManager: {
      getSessionId: () => "compact-lookalike-test",
      getEntries: () => [],
      getBranch: () => branch,
    },
  };

  await emit("turn_end", { message: rawY }, ctx);
  observeBodies.length = 0;

  await emit("session_before_compact", { preparation: {} }, ctx);
  await emit("session_shutdown", {}, ctx);

  assert.equal(observeBodies.length, 1);
  const sentIds = (observeBodies[0].messages ?? []).map((m) => m.rawContent?.id);
  assert.deepEqual(sentIds, ["x"], "the undelivered lookalike X sends; only the delivered Y is suppressed");
});

test("a replay credit recorded by a drain mid-scan does not suppress an earlier same-content entry (review cursor)", async () => {
  const { collectUnobservedBranchMessages, liveReplayKey, rememberLiveObservedReplayKey } = await import("./observe-flow.js");
  const { toObserveMessage } = await import("./messages.js");

  const rawA = { role: "user", content: "same text" };
  const pad = { role: "user", content: "pad" };
  const rawB = { role: "user", content: "same text" };
  const keys = new Map<string, number>();
  const pending = collectUnobservedBranchMessages("k", [{ id: "a", message: rawA }, { id: "pad", message: pad }, { id: "b", message: rawB }], {
    enrich: (entry: any) => entry.message,
    liveObservedReplayKeys: keys,
    syncBudgetMs: 0,
  });
  // A background drain delivers rawA during the scan's first yield and records
  // its replay credit. The scan already retained A, so this credit must not
  // reach back and suppress B — B was never delivered.
  setImmediate(() => {
    rememberLiveObservedReplayKey(keys, liveReplayKey(toObserveMessage(rawA)!, "k"));
  });
  const unobserved = await pending;
  assert.deepEqual(unobserved, [rawA, pad, rawB], "the mid-scan credit stays invisible to the in-flight scan");
});
