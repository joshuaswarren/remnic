import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
/**
 * PendingObserveExtractionTracker settle hygiene + COS-825 wait contract.
 *
 * Settle hygiene: `track`'s settle callback removes the pending entry on ANY
 * settle (fulfillment or rejection) while it is still the current entry, so
 * a settled failure never wedges the key and overlapping stalled tracks stay
 * bounded.
 *
 * COS-825 wait contract: `wait` observes its caller's abort signal and the
 * registered cancellation ONLY to stop waiting. A dead force-flush caller
 * must never cancel the tracked extractions — they were accepted by other
 * observes and keep running.
 */
import test from "node:test";

import { preemptedExtractionError } from "./abort-error.js";
import { PendingObserveExtractionTracker } from "./access-observe-helpers.js";
import { initLogger, type LoggerBackend } from "./logger.js";

function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

function rejectable() {
  const { promise, reject } = Promise.withResolvers<void>();
  return { promise, reject };
}

function stalled(): Promise<void> {
  const { promise } = Promise.withResolvers<void>();
  return promise;
}

test("a settled non-preempted rejection clears the pending entry", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  tracker.track(key, Promise.reject(new Error("extraction failed")));
  await settle();

  // The entry is gone: the next wait finds nothing pending and returns
  // instead of rethrowing the already-settled stale failure.
  await tracker.wait("session-a", "alice", "default");
});

test("a settled success clears the pending entry for the next observe", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  tracker.track(key, Promise.resolve());
  await settle();
  await tracker.wait("session-a", "alice", "default");
});

test("a chained non-preempted rejection clears the chained entry", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  tracker.track(key, Promise.resolve());
  tracker.track(key, Promise.reject(new Error("second failed")));
  await settle();
  await tracker.wait("session-a", "alice", "default");
});

test("a preempted rejection still clears the pending entry", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  tracker.track(key, Promise.reject(preemptedExtractionError()));
  await settle();
  await tracker.wait("session-a", "alice", "default");
});

test("a wait overlapping a failing extraction still surfaces the error", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  const { promise: extraction, reject } = rejectable();
  tracker.track(key, extraction);
  const waiter = assert.rejects(() => tracker.wait("session-a", "alice", "default"), /extraction failed/);
  await Promise.resolve();
  reject(new Error("extraction failed"));
  await waiter;
});

/**
 * Heap retention across overlapping stalled tracks (COS-825 follow-up of the
 * controller-set fix): the tracker keeps ONE merged promise per key, and any
 * settle deletes the entry, so retained heap stays flat. The child process
 * with --expose-gc keeps CI free of gc hooks in the main tree.
 */
// Runs the retention loop in one short-lived child process with --expose-gc,
// so CI exercises it without exposing gc to the whole test tree. The
// assertion keeps a wide margin, not a fixed runner heap limit.
function drain(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    const chunks: string[] = [];
    stream.on("data", (chunk) => chunks.push(String(chunk)));
    stream.on("end", () => resolve(chunks.join("")));
  });
}

async function retainedHeapInChild(): Promise<number> {
  const trackerSource = fileURLToPath(new URL("./access-observe-helpers.js", import.meta.url));
  const child = spawn(
    process.execPath,
    [
      "--expose-gc",
      "--input-type=module",
      "--import",
      "tsx",
      "-e",
      `import { pathToFileURL } from "node:url";
const { PendingObserveExtractionTracker } = await import(pathToFileURL(process.argv.at(-1)));
gc();
const before = process.memoryUsage().heapUsed;
const tracker = new PendingObserveExtractionTracker();
const key = tracker.key("session-a", "alice", "default");
for (let i = 0; i < 4000; i++) tracker.track(key, new Promise(() => {}));
gc();
console.log(JSON.stringify(process.memoryUsage().heapUsed - before));`,
      trackerSource,
    ],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe"] },
  );
  const [stdout, stderr, code] = await Promise.all([
    drain(child.stdout),
    drain(child.stderr),
    new Promise<number | null>((resolve) => child.on("close", resolve)),
  ]);
  assert.equal(code, 0, `retention child failed (${code}): ${stderr.slice(0, 400)}`);
  const lastLine = stdout.trim().split("\n").at(-1);
  assert.ok(lastLine !== undefined, `retention child printed no output: ${stderr.slice(0, 400)}`);
  return JSON.parse(lastLine);
}

test("retained heap stays bounded across overlapping stalled tracks", { timeout: 15000 }, async () => {
  const retained = await retainedHeapInChild();
  assert.ok(
    retained < 32 * 1024 * 1024,
    `retained ${(retained / 1048576).toFixed(1)}MB for 4000 tracks; per-key entries must not grow quadratically`,
  );
});

test("wait stops without cancelling tracked extractions when its abort signal fires", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  const { promise: extraction, resolve } = Promise.withResolvers<void>();
  tracker.track(key, extraction);
  const abortController = new AbortController();
  const waiter = tracker.wait("session-a", "alice", "default", abortController.signal);
  await Promise.resolve();
  abortController.abort();
  // Returns promptly — it does NOT wait behind the still-running extraction,
  // and it does not cancel or settle it (COS-825).
  await waiter;
  resolve();
  await extraction;
  await settle();
  // The extraction settled cleanly and the entry cleared: no cancellation
  // leaked into the accepted work.
  await tracker.wait("session-a", "alice", "default");
});

test("wait stops via the registered cancellation without cancelling tracked extractions", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  const { promise: extraction, resolve } = Promise.withResolvers<void>();
  tracker.track(key, extraction);
  // The flush deadline path registers a stop and calls it; nothing else.
  const { promise: stopRegistered, resolve: resolveStop } = Promise.withResolvers<() => void>();
  const waiter = tracker.wait("session-a", "alice", "default", undefined, (stop) => resolveStop(stop));
  const stop = await stopRegistered;
  stop();
  await waiter;
  resolve();
  await extraction;
  await settle();
  await tracker.wait("session-a", "alice", "default");
});

test("an entry settles once every generation settles and cleans up", { timeout: 2000 }, async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  const { promise: first, reject } = rejectable();
  tracker.track(key, first);
  const { promise: secondExtraction, resolve } = Promise.withResolvers<void>();
  tracker.track(key, secondExtraction);
  reject(preemptedExtractionError());
  resolve();
  await settle();
  await tracker.wait("session-a", "alice", "default");
});

test("wait surfaces a chained non-preempted rejection", async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  tracker.track(key, Promise.resolve());
  tracker.track(key, Promise.reject(new Error("extraction failed")));
  await assert.rejects(tracker.wait("session-a", "alice", "default"), /extraction failed/);
});

test("a wait overlapping a preempted rejection returns without throwing", { timeout: 2000 }, async () => {
  const tracker = new PendingObserveExtractionTracker();
  const key = tracker.key("session-a", "alice", "default");
  const { promise: extraction, reject } = rejectable();
  tracker.track(key, extraction);
  const waiter = tracker.wait("session-a", "alice", "default");
  await Promise.resolve();
  reject(preemptedExtractionError());
  await waiter;
});

test("two failed extractions tracked on one key each log exactly once", async () => {
  const errors: string[] = [];
  const backend: LoggerBackend = { info: () => {}, warn: () => {}, error: (m) => { errors.push(m); }, debug: () => {} };
  initLogger(backend, true);
  const tracker = new PendingObserveExtractionTracker();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  tracker.track("k", first.promise);
  tracker.track("k", second.promise);
  first.reject(new Error("first extraction failed X"));
  second.reject(new Error("second extraction failed Y"));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const failures = errors.filter((m) => m.includes("background extraction failed"));
  assert.deepEqual(failures.map((m) => (m.includes(" X") ? "X" : "Y")).sort(), ["X", "Y"], JSON.stringify(failures));
});
