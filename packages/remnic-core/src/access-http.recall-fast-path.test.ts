/**
 * Issue #14083 — /engram/v1/recall fast path.
 *
 * Darkhorse live voice turns stall behind background lanes (lcm-summarize
 * 429 storms + synchronous SQLite stretches pinned 115s/153s event-loop
 * lag in daemon.log while warm cached recall measured 270ms when
 * unblocked). The fast path serves identical recall envelopes from a
 * TTL-bounded in-memory map: zero boundary pipeline, zero SQLite, sub-ms
 * on the loop.
 *
 * Failing-first contract: before the fast path, EVERY recall POST walked
 * op.run -> service.recall; the second identical request re-paid the full
 * read cost. These tests pin (1) repeat envelopes are served without
 * touching the service again, (2) differing envelopes miss, (3) TTL expiry
 * re-reads, (4) errors are never cached, (5) fast-path latency holds a
 * generous bound across 100 repeats, (6) ttl <= 0 disables the path.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { EngramAccessHttpServer } from "./access-http.js";
import type { RecallRequest } from "./access-schema.js";
import {
  type EngramAccessMemorySummary,
  type EngramAccessObserveResponse,
  type EngramAccessRecallResponse,
  EngramAccessService,
  type EngramAccessWriteResponse,
} from "./access-service.js";
import { parseConfig } from "./config.js";
import type { Orchestrator } from "./orchestrator.js";

type RecallPostBody = Pick<RecallRequest, "query"> & Partial<Pick<RecallRequest, "namespace" | "traceId">>;

type RecallFastPathServiceExtras = Partial<
  Pick<EngramAccessService, "memoryStore" | "observe" | "peerDelete" | "peerForget" | "setCodingContext">
>;

type RecallHttpJson = EngramAccessRecallResponse | { error: string; code: string; message?: string };

type RecallFastPathStubHandle = {
  service: EngramAccessService;
  calls: () => number;
};

function memoryStoreWritten(): EngramAccessWriteResponse {
  return {
    schemaVersion: 1,
    operation: "memory_store",
    namespace: "",
    dryRun: false,
    accepted: true,
    queued: false,
    status: "stored",
  };
}

function observeAccepted(sessionKey: string): EngramAccessObserveResponse {
  return {
    accepted: 1,
    sessionKey,
    namespace: "",
    effectiveNamespace: "",
    lcmArchived: true,
    extractionQueued: false,
    transcriptPersisted: false,
  };
}

function recallResultSummary(id: string, content: string): EngramAccessMemorySummary {
  return {
    id,
    path: "/fixture",
    category: "note",
    status: "active",
    tags: [],
    preview: content,
    content,
  };
}

/** Minimal valid {@link EngramAccessRecallResponse} for recall stub impls. */
function recallResponseFixture(
  patch: Partial<EngramAccessRecallResponse> & Pick<EngramAccessRecallResponse, "count" | "memoryIds" | "results">
): EngramAccessRecallResponse {
  const { count, memoryIds, results, ...rest } = patch;
  return {
    query: "fixture",
    namespace: "",
    context: "",
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk",
    ...rest,
    count,
    memoryIds,
    results,
  };
}

function recallFastPathStub(
  recallImpl: () => Promise<EngramAccessRecallResponse>,
  extras: RecallFastPathServiceExtras = {}
): RecallFastPathStubHandle {
  let recallCalls = 0;
  // SAFETY: the prototype supplies the untouched service surface; this test overrides only recall and optional mutation stubs.
  const service = Object.create(EngramAccessService.prototype) as EngramAccessService;
  Reflect.set(service, "orchestrator", { config: {} });
  service.recall = async () => {
    recallCalls += 1;
    return recallImpl();
  };
  if (extras.memoryStore !== undefined) service.memoryStore = extras.memoryStore;
  if (extras.observe !== undefined) service.observe = extras.observe;
  if (extras.peerDelete !== undefined) service.peerDelete = extras.peerDelete;
  if (extras.peerForget !== undefined) service.peerForget = extras.peerForget;
  if (extras.setCodingContext !== undefined) service.setCodingContext = extras.setCodingContext;
  return { service, calls: () => recallCalls };
}

function makeServer(
  recallImpl: () => Promise<EngramAccessRecallResponse>,
  options: Partial<ConstructorParameters<typeof EngramAccessHttpServer>[0]> = {},
  extras: RecallFastPathServiceExtras = {}
) {
  const { service, calls } = recallFastPathStub(recallImpl, extras);
  const server = new EngramAccessHttpServer({
    service,
    port: 0,
    authToken: "test-token",
    adminConsoleEnabled: false,
    ...options,
  });
  return { server, calls };
}

async function postRecall(
  port: number,
  body: RecallPostBody,
  extraHeaders: Readonly<Record<string, string>> = {},
  bearerToken = "test-token"
): Promise<{ status: number; json: RecallHttpJson }> {
  const response = await fetch(`http://127.0.0.1:${port}/engram/v1/recall`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearerToken}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  // SAFETY: the recall route returns EngramAccessRecallResponse on 200 or the standard error envelope otherwise.
  const json = (await response.json()) as RecallHttpJson;
  return { status: response.status, json };
}

test("#14083: repeat identical recall is served from the fast path without a second service call", async () => {
  const { server, calls } = makeServer(async () =>
    recallResponseFixture({
      count: 1,
      memoryIds: ["m1"],
      results: [recallResultSummary("m1", "hello")],
    })
  );
  const status = await server.start();
  try {
    const body = { query: "darkhorse voice turn" };
    const first = await postRecall(status.port, body);
    assert.equal(first.status, 200);
    const second = await postRecall(status.port, body);
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, first.json);
    assert.equal(calls(), 1, "second identical recall must not re-enter the service");
  } finally {
    await server.stop();
  }
});

test("an empty deadline miss does not hide backend recovery within the TTL", async () => {
  const degraded = recallResponseFixture({
    count: 0,
    memoryIds: [],
    results: [],
    retrievalFailure: {
      reason: "backend_unavailable",
      detail: "qmd:deadline_exceeded (hot qmd enrichment abandoned (enrichment deadline))",
    },
  });
  const recovered = recallResponseFixture({
    count: 1, memoryIds: ["m1"], results: [recallResultSummary("m1", "hello")],
  });
  let available = false;
  const { server, calls } = makeServer(async () => available ? recovered : degraded, {
    recallFastPathTtlMs: 60_000,
  });
  const status = await server.start();
  try {
    const body = { query: "hourly degraded probe" };
    const first = await postRecall(status.port, body);
    assert.equal(first.status, 200);
    available = true;
    const second = await postRecall(status.port, body);
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, recovered);
    assert.equal(calls(), 2);
  } finally {
    await server.stop();
  }
});

test("#14083: cache hit applies the caller traceId and omits stale telemetry", async () => {
  const { server, calls } = makeServer(async () =>
    recallResponseFixture({
      count: 1,
      memoryIds: ["m1"],
      results: [recallResultSummary("m1", "hello")],
      traceId: "origin-trace",
      latencyMs: 999,
      timings: { search: "100ms" },
      recordedAt: "2026-01-01T00:00:00.000Z",
    })
  );
  const status = await server.start();
  try {
    const body = { query: "shared-query" };
    await postRecall(status.port, { ...body, traceId: "trace-a" });
    const hit = await postRecall(status.port, { ...body, traceId: "trace-b" });
    assert.equal(calls(), 1);
    assert.equal(hit.status, 200);
    assert.equal("traceId" in hit.json && hit.json.traceId, "trace-b");
    assert.equal("latencyMs" in hit.json, false);
    assert.equal("timings" in hit.json, false);
    assert.equal("recordedAt" in hit.json, false);
  } finally {
    await server.stop();
  }
});

test("#14083: differing envelopes miss the fast path", async () => {
  const { server, calls } = makeServer(async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }));
  const status = await server.start();
  try {
    await postRecall(status.port, { query: "alpha" });
    await postRecall(status.port, { query: "beta" });
    assert.equal(calls(), 2, "different query must re-enter the service");
  } finally {
    await server.stop();
  }
});

test("#14083: TTL expiry re-reads from the service", async (t) => {
  const { server, calls } = makeServer(async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }), {
    recallFastPathTtlMs: 60_000,
  });
  const status = await server.start();
  try {
    const body = { query: "expiry probe" };
    await postRecall(status.port, body);
    await postRecall(status.port, body);
    assert.equal(calls(), 1);
    // Deterministic expiry: shift Date.now past the TTL instead of sleeping.
    // Keep the configured TTL large so slow runners do not expire entries
    // while these first two requests are in flight.
    const realNow = Date.now();
    const shifted = t.mock.method(Date, "now", () => realNow + 61_000);
    try {
      await postRecall(status.port, body);
      assert.equal(calls(), 2, "expired entry must fall through to the service");
    } finally {
      shifted.mock.restore();
    }
  } finally {
    await server.stop();
  }
});

test("#14083: errors are never cached — the next request retries the service", async () => {
  let fail = true;
  const { server, calls } = makeServer(async () => {
    if (fail) throw new Error("backend is busy");
    return recallResponseFixture({ count: 0, memoryIds: [], results: [] });
  });
  const status = await server.start();
  try {
    const body = { query: "error path" };
    const failed = await postRecall(status.port, body);
    assert.notEqual(failed.status, 200);
    fail = false;
    const ok = await postRecall(status.port, body);
    assert.equal(ok.status, 200);
    assert.equal(calls(), 2, "failed attempt must not poison the fast path");
  } finally {
    await server.stop();
  }
});

test("#14083: fast-path latency holds a generous bound across 100 repeats", async () => {
  const { server, calls } = makeServer(async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }), {
    recallFastPathTtlMs: 60_000,
  });
  const status = await server.start();
  try {
    const body = { query: "latency bound" };
    await postRecall(status.port, body);
    const durations: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const t0 = performance.now();
      const response = await postRecall(status.port, body);
      durations.push(performance.now() - t0);
      assert.equal(response.status, 200);
    }
    assert.equal(calls(), 1, "all repeats must ride the fast path");
    const sorted = [...durations].sort((a, b) => a - b);
    const p99Index = Math.max(0, Math.ceil(sorted.length * 0.99) - 1);
    const p99 = sorted[p99Index] ?? sorted[sorted.length - 1];
    assert.ok(p99 !== undefined, "p99 sample must exist");
    // In-memory map hit + JSON response on loopback. p99 guards regressions
    // (a path that re-enters SQLite measures 100x this) without one GC pause
    // failing an otherwise-correct fast path on shared runners.
    assert.ok(p99 < 50, `p99 fast-path response ${p99.toFixed(1)}ms must stay under 50ms`);
  } finally {
    await server.stop();
  }
});

test("#14083: recallFastPathTtlMs <= 0 disables the fast path", async () => {
  const { server, calls } = makeServer(async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }), {
    recallFastPathTtlMs: 0,
  });
  const status = await server.start();
  try {
    const body = { query: "disabled path" };
    await postRecall(status.port, body);
    await postRecall(status.port, body);
    assert.equal(calls(), 2, "disabled fast path must always re-enter the service");
  } finally {
    await server.stop();
  }
});

test("#14083: fast path does not serve one principal's recall to another", async () => {
  let recallGeneration = 0;
  const { server, calls } = makeServer(
    async () => {
      recallGeneration += 1;
      return recallResponseFixture({
        count: 1,
        memoryIds: [`m${recallGeneration}`],
        results: [recallResultSummary(`m${recallGeneration}`, `principal-payload-${recallGeneration}`)],
      });
    },
    { trustPrincipalHeader: true }
  );
  const status = await server.start();
  try {
    const body = { query: "shared envelope" };
    const alice = await postRecall(status.port, body, { "x-engram-principal": "alice" });
    const bob = await postRecall(status.port, body, { "x-engram-principal": "bob" });
    assert.equal(alice.status, 200);
    assert.equal(bob.status, 200);
    assert.equal(calls(), 2, "each principal must get an independent recall");
    assert.notDeepEqual(bob.json, alice.json, "must not cross-serve cached principal results");
  } finally {
    await server.stop();
  }
});

test("#14083: durable memory write invalidates recall fast path", async () => {
  const { server, calls } = makeServer(
    async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }),
    {},
    {
      memoryStore: async () => memoryStoreWritten(),
    }
  );
  const status = await server.start();
  try {
    const body = { query: "invalidate-after-write" };
    await postRecall(status.port, body);
    await postRecall(status.port, body);
    assert.equal(calls(), 1, "repeat recall must hit the fast path before a write");
    const write = await fetch(`http://127.0.0.1:${status.port}/engram/v1/memories`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        content: "fast-path invalidation probe",
        schemaVersion: 1,
        idempotencyKey: "recall-fast-path-invalidate",
      }),
    });
    assert.equal(write.status, 201);
    await postRecall(status.port, body);
    assert.equal(calls(), 2, "recall after durable write must miss the fast path");
  } finally {
    await server.stop();
  }
});

test("#14083: setCodingContext invalidates recall fast path", async () => {
  const { server, calls } = makeServer(
    async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }),
    {},
    { setCodingContext: () => {} }
  );
  const status = await server.start();
  try {
    const body = { query: "invalidate-after-coding-context" };
    await postRecall(status.port, body);
    await postRecall(status.port, body);
    assert.equal(calls(), 1, "repeat recall must hit the fast path before context change");
    const setCtx = await fetch(`http://127.0.0.1:${status.port}/engram/v1/coding-context`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionKey: "voice", projectTag: "remnic" }),
    });
    assert.equal(setCtx.status, 200);
    await postRecall(status.port, body);
    assert.equal(calls(), 2, "recall after setCodingContext must miss the fast path");
  } finally {
    await server.stop();
  }
});

test("#14083: in-flight recall does not repopulate cache after write invalidation", async () => {
  const releaseRecall = Promise.withResolvers<void>();
  const { server, calls } = makeServer(
    async () => {
      await releaseRecall.promise;
      return recallResponseFixture({ count: 0, memoryIds: [], results: [] });
    },
    {},
    {
      memoryStore: async () => memoryStoreWritten(),
    }
  );
  const status = await server.start();
  try {
    const body = { query: "in-flight-invalidate" };
    const inFlight = postRecall(status.port, body);
    await new Promise<void>((resolve) => {
      const tick = () => {
        if (calls() >= 1) resolve();
        else setImmediate(tick);
      };
      tick();
    });
    const write = await fetch(`http://127.0.0.1:${status.port}/engram/v1/memories`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        content: "in-flight invalidation probe",
        schemaVersion: 1,
        idempotencyKey: "recall-fast-path-inflight-invalidate",
      }),
    });
    assert.equal(write.status, 201);
    releaseRecall.resolve();
    assert.equal((await inFlight).status, 200);
    await postRecall(status.port, body);
    assert.equal(calls(), 2, "recall after in-flight write must not ride a stale cache entry");
  } finally {
    await server.stop();
  }
});

test("#14083: namespace-scoped bearer tokens do not share recall fast-path entries", async () => {
  const { server, calls } = makeServer(
    async () =>
      recallResponseFixture({
        count: 1,
        memoryIds: ["m1"],
        results: [recallResultSummary("m1", "ns_a only")],
      }),
    {
      authToken: undefined,
      authTokenEntriesGetter: () => [
        { token: "tok-a", capabilities: { version: 1, namespaces: ["ns_a"] } },
        { token: "tok-b", capabilities: { version: 1, namespaces: ["ns_b"] } },
      ],
    }
  );
  const status = await server.start();
  try {
    const body = { query: "scoped probe", namespace: "ns_a" };
    const allowed = await postRecall(status.port, body, {}, "tok-a");
    assert.equal(allowed.status, 200);
    const denied = await postRecall(status.port, body, {}, "tok-b");
    assert.equal(denied.status, 403);
    assert.equal(calls(), 1, "forbidden recall must not reuse another token's cached envelope");
  } finally {
    await server.stop();
  }
});

test("#14083: observe invalidates recall fast path", async () => {
  const { server, calls } = makeServer(
    async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }),
    {},
    {
      observe: async () => observeAccepted("observe-session"),
    }
  );
  const status = await server.start();
  try {
    const recallBody = { query: "after observe" };
    await postRecall(status.port, recallBody);
    await postRecall(status.port, recallBody);
    assert.equal(calls(), 1);
    const observe = await fetch(`http://127.0.0.1:${status.port}/engram/v1/observe`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionKey: "observe-session",
        messages: [{ role: "user", content: "new fact" }],
        idempotencyKey: "recall-fast-path-observe-invalidate",
      }),
    });
    assert.equal(observe.status, 202);
    await postRecall(status.port, recallBody);
    assert.equal(calls(), 2, "recall after observe must miss the fast path");
  } finally {
    await server.stop();
  }
});

test("#14083: peer delete invalidates recall fast path", async () => {
  const { server, calls } = makeServer(
    async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }),
    {
      authToken: undefined,
      authTokenEntriesGetter: () => [
        {
          token: "test-token",
          capabilities: { version: 1, ops: ["recall", "peer_delete"] },
        },
      ],
    },
    {
      peerDelete: async () => ({ ok: true, deleted: true }),
    }
  );
  const status = await server.start();
  try {
    const recallBody = { query: "after peer delete" };
    await postRecall(status.port, recallBody);
    await postRecall(status.port, recallBody);
    assert.equal(calls(), 1);
    const del = await fetch(`http://127.0.0.1:${status.port}/engram/v1/peers/p1`, {
      method: "DELETE",
      headers: { authorization: "Bearer test-token" },
    });
    assert.equal(del.status, 200);
    await postRecall(status.port, recallBody);
    assert.equal(calls(), 2, "recall after peer delete must miss the fast path");
  } finally {
    await server.stop();
  }
});

test("#14083: peer forget invalidates recall fast path", async () => {
  const { server, calls } = makeServer(
    async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }),
    {
      authToken: undefined,
      authTokenEntriesGetter: () => [
        {
          token: "test-token",
          capabilities: { version: 1, ops: ["recall", "peer_forget"] },
        },
      ],
    },
    {
      peerForget: async () => ({ ok: true, purged: true }),
    }
  );
  const status = await server.start();
  try {
    const recallBody = { query: "after peer forget" };
    await postRecall(status.port, recallBody);
    await postRecall(status.port, recallBody);
    assert.equal(calls(), 1);
    const forget = await fetch(`http://127.0.0.1:${status.port}/engram/v1/peers/p2?forget=true`, {
      method: "DELETE",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ confirm: "yes" }),
    });
    assert.equal(forget.status, 200);
    await postRecall(status.port, recallBody);
    assert.equal(calls(), 2, "recall after peer forget must miss the fast path");
  } finally {
    await server.stop();
  }
});

test("#14083: includeDebug bypasses the recall fast path", async () => {
  const { server, calls } = makeServer(async () => recallResponseFixture({ count: 0, memoryIds: [], results: [] }));
  const status = await server.start();
  try {
    const body = { query: "debug recall", includeDebug: true };
    await postRecall(status.port, body);
    await postRecall(status.port, body);
    assert.equal(calls(), 2, "debug recalls must not share cached bodies");
  } finally {
    await server.stop();
  }
});

test("#14083: recall fast-path cache hit still appends audit JSONL", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "recall-fast-audit-"));
  const config = parseConfig({ memoryDir: root, recallAuditLogEnabled: true });
  let recallCalls = 0;
  // SAFETY: constructor only needs orchestrator.config for audit adapter setup.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  const service = new EngramAccessService({ config } as unknown as Orchestrator);
  service.recall = async () => {
    recallCalls += 1;
    return recallResponseFixture({
      count: 1,
      memoryIds: ["m-audit"],
      results: [recallResultSummary("m-audit", "audited")],
      context: "audited context payload",
    });
  };
  const server = new EngramAccessHttpServer({
    service,
    port: 0,
    authToken: "test-token",
    adminConsoleEnabled: false,
  });
  const status = await server.start();
  try {
    const body = { query: "audit-fast-path", sessionKey: "sess-audit" };
    await postRecall(status.port, body);
    await postRecall(status.port, body);
    assert.equal(recallCalls, 1);
    const day = new Date().toISOString().slice(0, 10);
    const shardDir = path.join(root, "transcripts", day);
    const files = await readdir(shardDir);
    const lines = (await readFile(path.join(shardDir, files[0]), "utf8")).trim().split("\n");
    assert.equal(lines.length, 1, "cache hit must append an audit line when miss path skipped audit");
    assert.equal(JSON.parse(lines[0]).queryText, "audit-fast-path");
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});
