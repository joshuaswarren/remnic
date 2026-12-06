import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { EngramAccessHttpServer } from "./access-http.js";
import { EngramAccessService, type EngramAccessRecallRequest } from "./access-service.js";
import {
  type RecallCoordinatorHost,
  withRecallConcurrency,
} from "./access-recall-concurrency.js";
import { parseConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import { clearWearableConnectors, registerWearableConnector } from "./wearables/registry.js";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function waitFor<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

test("HTTP recall aborts in-flight work when the client disconnects", async () => {
  const recallStarted = deferred<void>();
  const recallSettled = deferred<void>();
  const forceRelease = deferred<void>();
  let observedSignal: AbortSignal | undefined;
  const service = {
    recall: async (input: EngramAccessRecallRequest) => {
      observedSignal = input.abortSignal;
      recallStarted.resolve();
      try {
        await Promise.race([
          forceRelease.promise,
          new Promise<void>((_resolve, reject) => {
            input.abortSignal?.addEventListener(
              "abort",
              () => reject(input.abortSignal?.reason),
              { once: true },
            );
          }),
        ]);
      } finally {
        recallSettled.resolve();
      }
      if (input.abortSignal?.aborted) {
        throw input.abortSignal.reason;
      }
      return {} as never;
    },
  } as unknown as EngramAccessService;
  const server = new EngramAccessHttpServer({
    service,
    port: 0,
    authToken: "test-token",
    adminConsoleEnabled: false,
  });
  const status = await server.start();

  try {
    const client = httpRequest({
      host: "127.0.0.1",
      port: status.port,
      path: "/engram/v1/recall",
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
    });
    client.on("error", () => {});
    client.end(JSON.stringify({ query: "slow recall" }));

    await waitFor(recallStarted.promise);
    assert.ok(observedSignal, "the HTTP request signal must reach the recall service");
    client.destroy();

    await waitFor(recallSettled.promise);
    assert.equal(observedSignal.aborted, true);
  } finally {
    forceRelease.resolve();
    await server.stop();
  }
});

test("disconnecting a wearable sync cancels the provider fetch and leaves the daemon usable", async () => {
  const memoryDir = await mkdtemp(join(tmpdir(), "remnic-http-wearable-abort-"));
  const source = "canceltest";
  const started = deferred();
  const cancelled = deferred();
  const release = deferred();
  let attempts = 0;
  registerWearableConnector({
    id: source,
    displayName: "Test wearable",
    factory: () => ({
      id: source,
      displayName: "Test wearable",
      verifyAuth: async () => ({ ok: true }),
      fetchConversations: async ({ signal }) => {
        if (++attempts === 1) {
          started.resolve();
          const aborted = deferred();
          signal?.addEventListener("abort", () => {
            cancelled.resolve();
            aborted.reject(signal.reason);
          }, { once: true });
          await Promise.race([release.promise, aborted.promise]);
        }
        return { conversations: [], nextCursor: null };
      },
    }),
  });
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: join(memoryDir, "workspace"),
    qmdEnabled: false,
    wearables: { enabled: true, autoSyncEnabled: false, sources: { [source]: { enabled: true, memoryMode: "off" } } },
  }));
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator),
    port: 0,
    authToken: "test-token",
    adminConsoleEnabled: false,
  });
  const status = await server.start();
  const headers = { authorization: "Bearer test-token", "content-type": "application/json" };
  const body = JSON.stringify({ source, date: "2026-06-11" });
  const client = httpRequest({
    hostname: "127.0.0.1",
    port: status.port,
    path: "/engram/v1/wearables/sync",
    method: "POST",
    headers,
  });
  client.on("error", () => {});
  try {
    client.end(body);
    await waitFor(started.promise);
    client.destroy();
    await waitFor(cancelled.promise);

    const response = await fetch(`http://127.0.0.1:${status.port}/remnic/v1/wearables/sync`, {
      method: "POST", headers, body, signal: AbortSignal.timeout(2_000),
    });
    assert.equal(response.status, 200);
    const { summaries } = z.object({
      summaries: z.array(z.object({ source: z.string(), days: z.array(z.string()) })),
    }).parse(await response.json());
    assert.deepEqual(summaries, [{ source, days: ["2026-06-11"] }]);
    assert.equal(attempts, 2);
  } finally {
    client.destroy();
    release.resolve();
    await server.stop();
    await orchestrator.destroy();
    clearWearableConnectors();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("stop() does not wait for an in-flight request longer than the grace period", async () => {
  // An in-flight recall or observe holds server.close() open. On jarvis-ml a
  // restart sat in listener-closure until systemd's 700 s stop timeout killed
  // the process. After the grace period stop() must cut the connection, which
  // also aborts the request's signal.
  const started = deferred<void>();
  const settled = deferred<void>();
  let observedSignal: AbortSignal | undefined;
  const stub: Pick<EngramAccessService, "recall"> = {
    recall: async (input: EngramAccessRecallRequest) => {
      observedSignal = input.abortSignal;
      started.resolve();
      await new Promise<void>((_resolve, reject) => {
        input.abortSignal?.addEventListener("abort", () => reject(input.abortSignal?.reason), { once: true });
      }).finally(() => settled.resolve());
      // SAFETY: the request is aborted before this return is read; the value is never used.
      return {} as never;
    },
  };
  // SAFETY: the server calls only recall on this route and the stub implements it.
  const service = stub as EngramAccessService;
  const server = new EngramAccessHttpServer({
    service,
    port: 0,
    authToken: "test-token",
    adminConsoleEnabled: false,
    stopGraceMs: 50,
  });
  const status = await server.start();
  const client = httpRequest({
    host: "127.0.0.1",
    port: status.port,
    path: "/engram/v1/recall",
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
  });
  client.on("error", () => {});
  client.end(JSON.stringify({ query: "never finishes" }));
  await waitFor(started.promise);

  await waitFor(server.stop(), 2_000);
  await waitFor(settled.promise);
  assert.equal(observedSignal?.aborted, true);
});

test("a queued recall rejects immediately on abort — before the holder releases — and never starts", async () => {
  const firstStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  let secondStarted = false;
  const service = Object.create(EngramAccessService.prototype) as EngramAccessService;
  const lockHost = service as unknown as {
    recallSemaphores: Map<string, unknown>;
    orchestrator: { config: Record<string, unknown> };
    withRecallConcurrency<T>(
      principal: string,
      abortSignal: AbortSignal | undefined,
      operation: (queueWaitMs: number) => Promise<T>,
    ): Promise<T>;
  };
  lockHost.recallSemaphores = new Map();
  // limit=1 => the second recall must queue behind the first.
  lockHost.orchestrator = { config: { recallMaxConcurrentPerPrincipal: 1 } };

  const first = withRecallConcurrency(lockHost as unknown as RecallCoordinatorHost, "principal", undefined, async () => {
    firstStarted.resolve();
    await releaseFirst.promise;
  });
  await firstStarted.promise;

  const controller = new AbortController();
  const second = withRecallConcurrency(lockHost as unknown as RecallCoordinatorHost, "principal", controller.signal, async () => {
    secondStarted = true;
  });
  controller.abort();

  // The queued recall rejects on abort WITHOUT waiting for the holder to
  // release — the #1906 behavior change (the old width-1 lock only re-checked
  // the abort signal after acquiring). The holder is still held here.
  await assert.rejects(waitFor(second), (error: Error) => error.name === "AbortError");
  assert.equal(secondStarted, false);

  releaseFirst.resolve();
  await first;
});

test("an aborted queued recall does not poison the per-principal recall lane", async () => {
  const firstStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  let secondStarted = false;
  let thirdStarted = false;
  const service = Object.create(EngramAccessService.prototype) as EngramAccessService;
  const lockHost = service as unknown as {
    recallSemaphores: Map<string, unknown>;
    orchestrator: { config: Record<string, unknown> };
    withRecallConcurrency<T>(
      principal: string,
      abortSignal: AbortSignal | undefined,
      operation: (queueWaitMs: number) => Promise<T>,
    ): Promise<T>;
  };
  lockHost.recallSemaphores = new Map();
  lockHost.orchestrator = { config: { recallMaxConcurrentPerPrincipal: 1 } };

  const first = withRecallConcurrency(lockHost as unknown as RecallCoordinatorHost, "principal", undefined, async () => {
    firstStarted.resolve();
    await releaseFirst.promise;
  });
  await firstStarted.promise;

  const controller = new AbortController();
  const second = withRecallConcurrency(lockHost as unknown as RecallCoordinatorHost, "principal", controller.signal, async () => {
    secondStarted = true;
  });
  const third = withRecallConcurrency(lockHost as unknown as RecallCoordinatorHost, "principal", undefined, async () => {
    thirdStarted = true;
  });
  controller.abort();
  releaseFirst.resolve();

  await first;
  await assert.rejects(waitFor(second), (error: Error) => error.name === "AbortError");
  await waitFor(third);
  assert.equal(secondStarted, false);
  assert.equal(thirdStarted, true);
});

function makeRecallServiceProbe(): {
  service: EngramAccessService;
  setExecuteRecall: (execute: () => Promise<void>) => void;
  requestFingerprint: () => unknown;
  stored: () => boolean;
} {
  const service = Object.create(EngramAccessService.prototype) as EngramAccessService;
  let executeRecall = async () => {};
  let capturedFingerprint: unknown;
  let didStore = false;
  const host = service as unknown as {
    recallSemaphores: Map<string, unknown>;
    recallInFlight: Map<string, unknown>;
    orchestrator: { config: Record<string, unknown> };
    resolveRequestPrincipal: () => string;
    budget: { record: () => { allowed: boolean }; release: () => void };
    executeRecall: () => Promise<{ response: Record<string, never>; budgetRecordPrincipal: null }>;
    handleIdempotentRead: (options: {
      requestFingerprint: unknown;
      execute: () => Promise<Record<string, never>>;
    }) => Promise<Record<string, never>>;
  };
  host.recallSemaphores = new Map();
  host.recallInFlight = new Map();
  host.orchestrator = {
    config: { recallMaxConcurrentPerPrincipal: 4, recallSingleFlightEnabled: true },
  };
  host.resolveRequestPrincipal = () => "principal";
  host.budget = { record: () => ({ allowed: true }), release: () => {} };
  host.executeRecall = async () => {
    await executeRecall();
    return { response: {}, budgetRecordPrincipal: null };
  };
  host.handleIdempotentRead = async (options) => {
    capturedFingerprint = options.requestFingerprint;
    const response = await options.execute();
    didStore = true;
    return response;
  };
  return {
    service,
    setExecuteRecall: (execute) => {
      executeRecall = execute;
    },
    requestFingerprint: () => capturedFingerprint,
    stored: () => didStore,
  };
}

test("recall excludes its abort signal from the idempotency fingerprint", async () => {
  const probe = makeRecallServiceProbe();
  await probe.service.recall({
    query: "same payload",
    idempotencyKey: "same-key",
    abortSignal: new AbortController().signal,
  });

  assert.equal(
    Object.hasOwn(probe.requestFingerprint() as object, "abortSignal"),
    false,
  );
});

test("a keyed recall persists its completed result even when the caller disconnects (#1906 r5 #1)", async () => {
  // The pipeline runs to completion; the caller aborts mid-flight. Idempotent
  // persistence must be decoupled from the caller's connection, so the result
  // IS stored (a retry of the key returns it) while the caller still sees the
  // AbortError for its own disconnected request.
  const probe = makeRecallServiceProbe();
  const controller = new AbortController();
  probe.setExecuteRecall(async () => {
    controller.abort();
  });

  await assert.rejects(
    probe.service.recall({
      query: "cancelled",
      idempotencyKey: "cancelled-key",
      abortSignal: controller.signal,
    }),
    (error: Error) => error.name === "AbortError",
  );
  assert.equal(probe.stored(), true);
});

test("a keyed recall does not store when the pipeline itself throws", async () => {
  // When the underlying pipeline fails/aborts (throws), nothing is persisted —
  // a retry re-executes rather than replaying a failed result.
  const probe = makeRecallServiceProbe();
  probe.setExecuteRecall(async () => {
    throw new Error("pipeline failed");
  });

  await assert.rejects(
    probe.service.recall({ query: "boom", idempotencyKey: "boom-key" }),
    /pipeline failed/,
  );
  assert.equal(probe.stored(), false);
});
