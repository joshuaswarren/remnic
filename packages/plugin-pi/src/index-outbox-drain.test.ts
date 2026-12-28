import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { withHeldFileLock } from "@remnic/core/utils/serialize-mutations";

import { RemnicClient, RemnicHttpError } from "./client.js";
import type { RemnicPiConfig } from "./config.js";
import { createRemnicPiExtension, observeMessages } from "./index.js";
import type { PiApi } from "./index.js";
import { observedMessageDedupeKey, sessionKeyFromContext, toObserveMessage } from "./messages.js";
import { drainObserveOutbox, settleObserveOutboxDrain, startObserveOutboxDrain } from "./observe-flow.js";
import { ObserveOutbox } from "./outbox.js";

// ---------------------------------------------------------------------------
// The outbox drain runs AFTER a successful live observe and must never hold up
// the live hook or turn its own failures into a failed live observe (review of
// #3380: a refused replay with retry-after made a live observe take 14 s, and a
// locked outbox file produced an "observe failed" error after both POSTs
// returned 200 and re-queued turns that were already delivered).
// ---------------------------------------------------------------------------

function drainTestConfig(outboxPath: string): RemnicPiConfig {
  return {
    remnicDaemonUrl: "http://127.0.0.1:4318",
    recallMode: "auto",
    recallTopK: 8,
    recallBudgetChars: 12000,
    recallEnabled: false,
    observeEnabled: true,
    observeSkipExtraction: false,
    compactionEnabled: false,
    mcpToolsEnabled: false,
    statusEnabled: false,
    requestTimeoutMs: 5_000,
    startupRequestTimeoutMs: 500,
    turnRequestTimeoutMs: 200,
    firstTurnRecallBudgetMs: 1000,
    observeMaxBytes: 102400,
    observeMaxRetries: 0,
    daemonCooldownMs: 1,
    recallTimeoutThreshold: 7,
    recallTimeoutWindow: 10,
    authToken: "test-token",
    observeOutboxPath: outboxPath,
  };
}

function tmpOutboxPath(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-pi-drain-")), "observe-outbox.jsonl");
}

function liveCtx(notify: (message: string, level: string) => void) {
  return {
    cwd: "/tmp/remnic-pi",
    sessionManager: { getSessionId: () => "live-session" },
    ui: { notify },
  };
}

const queuedEntry = {
  sessionKey: "other-session",
  cwd: "/tmp/remnic-pi",
  messages: [{ role: "user" as const, content: "queued earlier" }],
  messageHashes: ["hash-queued-earlier"],
};

test("a multi-chunk replay resumes at the first unacknowledged chunk across spill and restart", async (t) => {
  const file = tmpOutboxPath();
  const config = { ...drainTestConfig(file), observeMaxBytes: 1024, turnRequestTimeoutMs: 5000 };
  const outbox = new ObserveOutbox(file, { maxEntries: 1 });
  const messages = ["one", "two", "end"].map((name) => ({ role: "user" as const, content: name.repeat(200) }));
  await outbox.enqueue({ ...queuedEntry, messages, messageHashes: ["1", "2", "3"] });
  await outbox.enqueue({ ...queuedEntry, destination: "elsewhere" });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const keys: string[] = [];
  globalThis.fetch = async (_url, init) => {
    keys.push(JSON.parse(String(init?.body)).idempotencyKey);
    return keys.length === 2 ? new Response("{}", { status: 503 }) : new Response("{}", { status: 202 });
  };
  const drain = (queue: ObserveOutbox) =>
    drainObserveOutbox({ notify: () => {} }, new RemnicClient(config), config, queue, new Set());
  await drain(outbox);
  assert.equal(keys.length, 2);
  assert.deepEqual(await outbox.pendingHashes(config.remnicDaemonUrl), new Set(["1", "2", "3"]));
  const future = Date.now() + 60_000;
  t.mock.method(Date, "now", () => future);
  await drain(new ObserveOutbox(file, { maxEntries: 1 }));
  assert.equal(keys.length, 4, "retry does not spend the next turn's budget resending the admitted prefix");
  assert.equal(keys[2], keys[1], "the ambiguous chunk is retried with its original key");
  assert.equal(new Set(keys).size, 3);
  assert.equal(await outbox.size(), 1, "only the foreign entry remains");
});

test("cooldown skips the network, not durable capture of each new turn", async () => {
  const file = tmpOutboxPath();
  const config = drainTestConfig(file);
  const outbox = new ObserveOutbox(file);
  const client = new RemnicClient(config);
  client.markUnreachable(60_000);
  let calls = 0;
  client.observe = async () => { calls += 1; return {}; };
  const notifications: string[] = [];
  const ctx = liveCtx((message) => notifications.push(message));
  for (const content of ["first", "second", "second"]) {
    await observeMessages(ctx, client, [{ id: content, role: "user", content }], new Set(), undefined, config, outbox);
  }
  assert.equal(calls, 0);
  assert.deepEqual(notifications, []);
  const delivered: string[] = [];
  await new ObserveOutbox(file).drain(async (entry) => { delivered.push(entry.messages[0].content); });
  assert.deepEqual(delivered, ["first", "second"]);
});

test("a live observe returns without waiting for a refused queued replay", async (t) => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue(queuedEntry);

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let replayAttempts = 0;
  const releaseReplay = Promise.withResolvers<void>();
  globalThis.fetch = async (_input, init) => {
    // SAFETY: this test's own fetch mock serialized the request body; only messages[0].content is read.
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ content?: string }> };
    if (body.messages?.[0]?.content === "live turn") return new Response(JSON.stringify({ ok: true }), { status: 200 });
    replayAttempts += 1;
    // The first replay is held open until the test's assertions are done: the
    // live hook cannot wait even on a replay that never answers. Releasing it
    // answers 401 so the drain stops on a blocked refusal — a 503 would park on
    // its unref'd retry sleep and leave this test awaiting an empty event loop.
    if (replayAttempts === 1) await releaseReplay.promise;
    return new Response(JSON.stringify({ error: "token rejected" }), { status: 401 });
  };

  const notifications: Array<{ message: string; level: string }> = [];
  const started = Date.now();
  await observeMessages(
    liveCtx((message, level) => notifications.push({ message, level })),
    new RemnicClient(config),
    [{ id: "l-1", role: "user", content: "live turn" }],
    new Set<string>(),
    undefined,
    config,
    outbox
  );
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1500, `the live hook must not wait for the replay (took ${elapsed} ms)`);
  assert.equal(await outbox.size(), 1, "the refused entry is still queued, never dropped");
  assert.ok(!notifications.some((n) => n.level === "error"), "no error for a successful live observe");
  assert.ok(replayAttempts <= 4, "the background drain stays bounded");

  // Finish the background drain under this test's own mock before fetch is
  // restored (#3381 item 9): the released attempt's 401 stops the drain on the
  // blocked path, which keeps the queue and does not sleep.
  releaseReplay.resolve();
  await settleObserveOutboxDrain(outbox);
  assert.equal(await outbox.size(), 1, "a blocked refusal keeps the capture queued");
  assert.ok(replayAttempts <= 4, "the drain made at most its bounded attempts");
});

test("losing the outbox lock race after a delivered replay stays silent and keeps the entry queued", async (t) => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  // The drain's removal retries will wait at most 150 ms per attempt for the file lock.
  const outbox = new ObserveOutbox(outboxPath, { lockMaxWaitMs: 150 });
  await outbox.enqueue(queuedEntry);

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const sent: string[] = [];
  globalThis.fetch = async (_input, init) => {
    // SAFETY: this test's own fetch mock serialized the request body; only messages[0].content is read.
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ content?: string }> };
    sent.push(body.messages?.[0]?.content ?? "");
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  // Another pi process holds the outbox lock for the whole drain: the replay
  // send reaches the daemon, but recording the delivery cannot take the lock.
  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = withHeldFileLock(`${outboxPath}.lock`, { staleMs: 60_000, maxWaitMs: 1000 }, async (got) => {
    assert.ok(got, "test setup: the lock was acquired");
    acquired.resolve();
    await release.promise;
  });
  await acquired.promise;

  const notifications: Array<{ message: string; level: string }> = [];
  await observeMessages(
    liveCtx((message, level) => notifications.push({ message, level })),
    new RemnicClient(config),
    [{ id: "l-2", role: "user", content: "live turn" }],
    new Set<string>(),
    undefined,
    config,
    outbox
  );
  await settleObserveOutboxDrain(outbox);
  release.resolve();
  await holder;

  assert.deepEqual(sent, ["live turn", "queued earlier"], "both POSTs succeeded");
  assert.ok(!notifications.some((n) => n.level === "error"), `no error notification (got ${JSON.stringify(notifications)})`);
  assert.deepEqual(
    notifications.filter((n) => n.level === "warning"),
    [],
    "losing the lock race is a normal skip, not a user-facing warning",
  );
  const queued = fs
    .readFileSync(outboxPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  assert.equal(queued.length, 1, "the delivered live turn was not queued again");
  assert.ok(queued[0].includes("queued earlier"), "the unrecorded replay stays queued and converges on a later drain");
});

test("session start survives a locked outbox: no rejection, bounded, and the startup probe still runs", async (t) => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const seeded = new ObserveOutbox(outboxPath);
  await seeded.enqueue({ ...queuedEntry, sessionKey: "session-start-locked" });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  // Another pi process holds the outbox lock for longer than the whole test.
  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = withHeldFileLock(`${outboxPath}.lock`, { staleMs: 60_000, maxWaitMs: 1000 }, async (got) => {
    assert.ok(got, "test setup: the lock was acquired");
    acquired.resolve();
    await release.promise;
  });
  await acquired.promise;

  type TestPiEventHandler = Parameters<PiApi["on"]>[1];
  const handlers = new Map<string, TestPiEventHandler[]>();
  const pi: PiApi = {
    on: (event, handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: () => undefined,
    registerTool: () => undefined,
    appendEntry: () => undefined,
  };
  await createRemnicPiExtension({ config })(pi);

  const notifications: Array<{ message: string; level: string }> = [];
  const started = Date.now();
  try {
    for (const handler of handlers.get("session_start") ?? []) {
      await handler(
        {},
        {
          cwd: "/tmp/remnic-pi",
          ui: {
            setStatus: () => undefined,
            notify: (message: string, level: string) => notifications.push({ message, level }),
          },
          sessionManager: { getSessionId: () => "session-start-locked", getEntries: () => [] },
        }
      );
    }
  } finally {
    release.resolve();
    await holder;
  }
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 4500, `session start stays bounded while the outbox is locked (took ${elapsed} ms)`);
  assert.ok(!notifications.some((n) => n.level === "error"), "no error notification");
  // The startup probe chain runs in the background after the drain step.
  const deadline = Date.now() + 2000;
  while (!urls.some((url) => !url.endsWith("/engram/v1/observe")) && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(urls.some((url) => !url.endsWith("/engram/v1/observe")), "the startup health probe still ran");
});

test("#3381: a replay stopped by rejected credentials names the credentials, not daemon saturation", async () => {
  for (const status of [400, 401, 403, 503]) {
    const outboxPath = tmpOutboxPath();
    const config = drainTestConfig(outboxPath);
    const outbox = new ObserveOutbox(outboxPath);
    await outbox.enqueue(queuedEntry);
    const client = new RemnicClient(config);
    client.observe = async () => {
      throw new RemnicHttpError(status, `HTTP ${status}`);
    };
    const warnings: string[] = [];
    const session = { notify: (message: string) => warnings.push(message) };

    await drainObserveOutbox(session, client, config, outbox, new Set<string>(), undefined, true);

    assert.equal(await outbox.size(), 1, `HTTP ${status}: the capture stays queued`);
    const saturated = warnings.some((message) => message.includes("daemon saturated"));
    if (status === 503) {
      assert.ok(saturated, "a capacity stop still reports saturation");
    } else if (status === 400) {
      assert.ok(warnings.some((message) => message.includes("permanently rejected")), "the rejection cause reaches the user");
      assert.equal(saturated, false, "a permanent rejection is not daemon saturation");
    } else {
      assert.ok(
        warnings.some((message) => message.includes(`rejected the request credentials (HTTP ${status})`)),
        `HTTP ${status}: the stop reason reaches the user`,
      );
      assert.equal(saturated, false, `HTTP ${status}: a credential stop is not daemon saturation`);
    }
  }
});

test("replay sends the queued entry's principal, not the draining process's", async (t) => {
  const outboxPath = tmpOutboxPath();
  // The draining process resolves its own pane identity; the queued entry was
  // written by a different pane and must keep its own label (#3461 review).
  const config = { ...drainTestConfig(outboxPath), principal: "wD6:p1@drainer-host" };
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue({ ...queuedEntry, principal: "w7P:p2@writer-host" });
  await outbox.enqueue({ ...queuedEntry, sessionKey: "entry-no-principal", messageHashes: ["hash-no-principal"] });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const sentPrincipals: Array<string | null> = [];
  globalThis.fetch = async (_input, init) => {
    sentPrincipals.push(new Headers(init?.headers).get("x-engram-principal"));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const session = { notify: () => {} };
  await drainObserveOutbox(session, new RemnicClient(config), config, outbox, new Set<string>(), undefined, true);
  assert.equal(sentPrincipals.length, 1, "bounded replay stops after one delivery");
  assert.equal(await outbox.size(), 1, "the next entry remains queued");
  await drainObserveOutbox(session, new RemnicClient(config), config, outbox, new Set<string>(), undefined, true);

  assert.equal(sentPrincipals[0], "w7P:p2@writer-host", "queued writer identity survives a foreign drainer");
  assert.equal(sentPrincipals[1], "wD6:p1@drainer-host", "entries without a principal keep the drainer's");
});

test("#3381: a foreign session's delivered entry updates that session's state, not the drainer's", async () => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue(queuedEntry); // sessionKey "other-session"
  await outbox.enqueue({ ...queuedEntry, sessionKey: "gone-session", messageHashes: ["hash-gone"] });
  const client = new RemnicClient(config);
  client.observe = async () => ({ ok: true });

  const drainerHashes = new Set<string>();
  const drainerReplayKeys = new Map<string, number>();
  const writerState = { observedHashes: new Set<string>(), liveObservedReplayKeys: new Map<string, number>() };
  const session = { notify: () => {} };

  await drainObserveOutbox(
    session,
    client,
    config,
    outbox,
    drainerHashes,
    drainerReplayKeys,
    true,
    (key) => (key === "other-session" ? writerState : undefined),
  );

  // The writer's own live session state learns what was delivered under its
  // identity, so its shutdown replay does not send the same turns twice.
  assert.ok(writerState.observedHashes.has("hash-queued-earlier"));
  assert.equal(writerState.liveObservedReplayKeys.size, 1);
  // And the drainer's dedup state is not polluted with foreign identities -
  // not by the live writer's entry nor by an entry whose session is gone.
  assert.equal(drainerHashes.size, 0);
  assert.equal(drainerReplayKeys.size, 0);
});

test("a lost-response replay keeps the live attempt's idempotency key even when rawContent is bounded out", async (t) => {
  // #3381 review: the daemon dedupes on the idempotency key, which is hashed
  // over the exact body. Bounding rawContent only at enqueue makes the replay
  // body differ from the live body — a lost-response replay then ingests twice.
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const keys: Array<string | undefined> = [];
  let calls = 0;
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    // SAFETY: this test's own fetch mock serialized the request body; only the key is read.
    const body = JSON.parse(String(init?.body ?? "{}")) as { idempotencyKey?: string };
    keys.push(body.idempotencyKey);
    return calls === 1
      ? new Response(JSON.stringify({ error: "internal_error" }), { status: 500 })
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const big = { id: "l-big", role: "user", content: "live turn", blob: "x".repeat(64 * 1024) };
  await observeMessages(liveCtx(() => {}), new RemnicClient(config), [big], new Set<string>(), undefined, config, outbox);
  assert.equal(await outbox.size(), 1, "the ambiguous 500 queues the turn");

  await drainObserveOutbox({ notify: () => {} }, new RemnicClient(config), config, outbox, new Set<string>(), undefined, true);

  assert.ok(keys[0] && keys[1], "the live attempt and the replay each carried an idempotency key");
  assert.equal(keys[1], keys[0], "the replay must reuse the live attempt's key or the daemon ingests twice");
});

test("a queued entry bound to another daemon does not suppress the live capture for this one", async (t) => {
  // #3504 CodeRabbit: pendingHashes must be destination-aware — an entry bound
  // to daemon-a is never delivered to this daemon, so its hash cannot skip the
  // live send here.
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath); // remnicDaemonUrl http://127.0.0.1:4318
  const outbox = new ObserveOutbox(outboxPath);
  const raw = { id: "l-1", role: "user", content: "shared capture" };
  const message = toObserveMessage(raw);
  assert.ok(message);
  // Both fixture values derive from the ctx the live path gets: the outbox
  // hash only suppresses when it is computed over the SAME session key
  // ("pi:live-session", not "live-session") the live observe resolves.
  const ctx = liveCtx(() => {});
  const liveSessionKey = sessionKeyFromContext(ctx);
  await outbox.enqueue({
    ...queuedEntry,
    sessionKey: liveSessionKey,
    destination: "http://daemon-a:4318",
    messageHashes: [observedMessageDedupeKey(message, liveSessionKey)],
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let sent = 0;
  globalThis.fetch = async () => {
    sent += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  await observeMessages(ctx, new RemnicClient(config), [raw], new Set<string>(), undefined, config, outbox);
  await settleObserveOutboxDrain(outbox);
  assert.equal(sent, 1, "the capture reaches this daemon instead of being suppressed by the foreign entry");
  assert.equal(await outbox.size(), 1, "the foreign entry stays queued for its own daemon");
});

test("a successful bounded send leaving entries reports no daemon saturation", async () => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue(queuedEntry);
  await outbox.enqueue({ ...queuedEntry, sessionKey: "second-entry", messageHashes: ["hash-second"] });

  const client = new RemnicClient(config);
  let sends = 0;
  client.observe = async () => {
    sends += 1;
    return { ok: true };
  };
  const warnings: string[] = [];
  const session = { notify: (message: string) => warnings.push(message) };

  await drainObserveOutbox(session, client, config, outbox, new Set<string>(), undefined, true);

  assert.equal(sends, 1, "the bounded drain sent exactly one capture");
  assert.equal(await outbox.size(), 1, "the second entry remains queued");
  assert.equal(
    warnings.some((message) => message.includes("daemon saturated")),
    false,
    "normal bounded pacing after a successful send is not saturation"
  );
});

test("background drains coalesce: within the window a drain runs only when an entry is due", async () => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue(queuedEntry);
  const client = new RemnicClient(config);
  let sends = 0;
  let failSends = true;
  client.observe = async () => {
    sends += 1;
    if (failSends) throw new RemnicHttpError(503, "at capacity", "capture_capacity_exceeded", 60_000);
    return { ok: true };
  };
  const session = { notify: () => {} };
  const coalesce = { coalesceMs: 60_000 };

  // First trigger drains: the send fails and the entry earns a persisted backoff.
  await startObserveOutboxDrain(session, client, config, outbox, new Set<string>(), undefined, false, undefined, coalesce);
  await settleObserveOutboxDrain(outbox);
  assert.equal(sends, 1, "the first trigger drained");

  // Second trigger inside the window: the entry is not due yet, so no drain runs.
  await startObserveOutboxDrain(session, client, config, outbox, new Set<string>(), undefined, false, undefined, coalesce);
  await settleObserveOutboxDrain(outbox);
  assert.equal(sends, 1, "the coalesced trigger skipped the not-yet-due entry");

  // A fresh entry (due now) inside the window still drains, and delivers.
  await outbox.enqueue({ ...queuedEntry, sessionKey: "fresh-session", messageHashes: ["hash-fresh"] });
  failSends = false;
  await startObserveOutboxDrain(session, client, config, outbox, new Set<string>(), undefined, false, undefined, coalesce);
  await settleObserveOutboxDrain(outbox);
  assert.equal(sends, 2, "an entry due now overrides the coalesce window");
  assert.equal(await outbox.size(), 1, "only the backed-off entry remains");
});

test("a bounded drain respects a persisted backoff and sends nothing until due", async () => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue(queuedEntry);
  const client = new RemnicClient(config);
  let sends = 0;
  client.observe = async () => {
    sends += 1;
    throw new RemnicHttpError(503, "at capacity", "capture_capacity_exceeded", 60_000);
  };
  const session = { notify: () => {} };

  await drainObserveOutbox(session, client, config, outbox, new Set<string>(), undefined, true);
  assert.equal(sends, 1, "the bounded drain attempted the fresh entry");

  // Immediately after the failure the entry is inside its persisted backoff:
  // startup and shutdown replays must not stomp it.
  await drainObserveOutbox(session, client, config, outbox, new Set<string>(), undefined, true);
  assert.equal(sends, 1, "the bounded drain skipped the not-yet-due entry");
  assert.equal(await outbox.size(), 1, "the entry stays queued for its due time");
});

test("a daemon response showing the capture was already admitted delivers the entry", async () => {
  const outboxPath = tmpOutboxPath();
  const config = drainTestConfig(outboxPath);
  const outbox = new ObserveOutbox(outboxPath);
  await outbox.enqueue(queuedEntry);
  const client = new RemnicClient(config);
  let sends = 0;
  client.observe = async () => {
    sends += 1;
    // The daemon answers a replayed idempotency key from its cache (HTTP 202 shape).
    return { ok: true, idempotencyReplay: true };
  };
  const warnings: string[] = [];
  const session = { notify: (message: string) => warnings.push(message) };

  await drainObserveOutbox(session, client, config, outbox, new Set<string>(), undefined, true);

  assert.equal(sends, 1, "the queued entry was replayed once");
  assert.equal(await outbox.size(), 0, "an already-admitted capture is removed, never re-queued");
  assert.deepEqual(warnings, [], "an admitted replay is a delivery, not a saturation event");
});
