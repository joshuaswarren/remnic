/**
 * Keyed force-flush preemption must abort ONLY the armed slot matching the
 * caller's session key.
 *
 * Follow-up to the caller-key forwarding: `preemptRunning(preferredKey?)`
 * falls back to the newest armed slot whenever no key-matched slot is armed,
 * so a force-flush whose own extraction is not (yet) armed still killed an
 * unrelated background task - the exact failure PR #3468 reports. The
 * coordinator therefore gains `preemptKeyed(key)`: abort every armed slot
 * whose key matches, and abort nothing when none does. `preemptRunning`
 * keeps its newest-slot fallback for the keyless call sites (front-enqueue
 * flush path).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ExtractionQueueCoordinator } from "./orchestration/extraction-queue-coordinator.js";

interface Capture {
  key: string;
  aborted: string[];
}

function captureSlot(
  coordinator: ExtractionQueueCoordinator,
  capture: Capture,
  key: string,
): void {
  const slot = coordinator.registerPreemptSlot(key);
  slot.arm(() => void capture.aborted.push(key));
}

test("preemptKeyed aborts only the armed slot with the matching key", () => {
  const coordinator = new ExtractionQueueCoordinator();
  const mine: Capture = { key: "sess-a", aborted: [] };
  const other: Capture = { key: "sess-b", aborted: [] };
  captureSlot(coordinator, mine, "sess-a");
  captureSlot(coordinator, other, "sess-b");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(mine.aborted, ["sess-a"]);
  assert.deepEqual(other.aborted, []);
});

test("preemptKeyed aborts nothing when no armed slot matches", () => {
  const coordinator = new ExtractionQueueCoordinator();
  const other: Capture = { key: "sess-b", aborted: [] };
  captureSlot(coordinator, other, "sess-b");
  coordinator.preemptKeyed("sess-c");
  assert.deepEqual(other.aborted, []);
});

test("preemptRunning keeps the newest-slot fallback for keyless calls", () => {
  const coordinator = new ExtractionQueueCoordinator();
  const first: Capture = { key: "sess-a", aborted: [] };
  const second: Capture = { key: "sess-b", aborted: [] };
  captureSlot(coordinator, first, "sess-a");
  captureSlot(coordinator, second, "sess-b");
  coordinator.preemptRunning();
  assert.deepEqual(first.aborted, []);
  assert.deepEqual(second.aborted, ["sess-b"]);
});

test("preemptKeyed latches a key: the retried generation is not re-preempted", () => {
  const coordinator = new ExtractionQueueCoordinator();
  const first: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, first, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(first.aborted, ["sess-a"]);

  // The retry arms a fresh slot; a second flush must let it finish (COS-825
  // preemption livelock: repeated flushes killed every retried generation).
  const retried: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, retried, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(retried.aborted, [], "a key already preempted once must not be preempted again");
});

test("a successful task for the key clears the latch and restores flush priority", async () => {
  const coordinator = new ExtractionQueueCoordinator();
  const first: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, first, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(first.aborted, ["sess-a"]);

  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  coordinator.enqueue(() => gate, { key: "sess-a" });
  release();
  assert.equal(await coordinator.waitForIdle(2000), true);

  const next: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, next, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(next.aborted, ["sess-a"], "a completed episode resets priority");
});

test("preemptRunning skips a latched same-key victim but still steals an unrelated slot", () => {
  const coordinator = new ExtractionQueueCoordinator();
  const first: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, first, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(first.aborted, ["sess-a"]);

  const retried: Capture = { key: "sess-a", aborted: [] };
  const other: Capture = { key: "sess-b", aborted: [] };
  captureSlot(coordinator, retried, "sess-a");
  captureSlot(coordinator, other, "sess-b");
  coordinator.preemptRunning("sess-a");
  assert.deepEqual(retried.aborted, [], "latched same-key slot must survive the flush's slot steal");
  assert.deepEqual(other.aborted, ["sess-b"], "unrelated slot steal keeps flush priority");
});

test("keyless preemptRunning latches the victim's key too", () => {
  const coordinator = new ExtractionQueueCoordinator();
  const victim: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, victim, "sess-a");
  coordinator.preemptRunning();
  assert.deepEqual(victim.aborted, ["sess-a"]);

  const retried: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, retried, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(retried.aborted, []);
});

test("preemptKeyed with no armed match does not latch the key", () => {
  const coordinator = new ExtractionQueueCoordinator();
  coordinator.preemptKeyed("sess-a");
  const later: Capture = { key: "sess-a", aborted: [] };
  captureSlot(coordinator, later, "sess-a");
  coordinator.preemptKeyed("sess-a");
  assert.deepEqual(later.aborted, ["sess-a"], "nothing was preempted, so priority is intact");
});
