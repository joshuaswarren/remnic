import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CONTRADICTION_VERBS, PREFERENCE_DRIFT_VERBS } from "./contradiction-review.js";
import { executeResolution, isValidResolutionVerb } from "./resolution.js";

function memoryDir(): string {
  return mkdtempSync(join(tmpdir(), "resolution-verbs-"));
}

type PairField = string | number | boolean | null | undefined | string[];

function writePair(dir: string, pairId: string, body: Record<string, PairField>): void {
  const review = join(dir, ".review", "contradictions");
  mkdirSync(review, { recursive: true });
  writeFileSync(join(review, `${pairId}.json`), JSON.stringify(body));
}

// SAFETY: the verb gates below all return before any storage call.
const storage = {} as never;

test("the verb gate accepts exactly the verbs of the two review-item kinds", () => {
  for (const verb of [...CONTRADICTION_VERBS, ...PREFERENCE_DRIFT_VERBS]) {
    assert.equal(isValidResolutionVerb(verb), true, verb);
  }
  for (const verb of ["", "KEEP-A", "keep-a ", "explode", "delete-everything"]) {
    assert.equal(isValidResolutionVerb(verb), false, verb || "(empty)");
  }
});

test("an unknown verb is a throw that names what arrived", async () => {
  // SAFETY: "explode" is intentionally not a valid verb; the test asserts the throw names it.
  await assert.rejects(
    executeResolution(memoryDir(), storage, "p-1", "explode" as never),
    /Invalid contradiction resolution verb: explode/
  );
});

test("a pair the queue does not hold is a soft answer, not an error", async () => {
  const got = await executeResolution(memoryDir(), storage, "p-missing", "keep-a");
  assert.deepEqual(got, { pairId: "p-missing", verb: "keep-a", affectedIds: [], message: "Pair p-missing not found" });
});

test("a pair id that tries to leave the review dir is refused outright", async () => {
  await assert.rejects(executeResolution(memoryDir(), storage, "../outside", "keep-a"), /Invalid pairId/);
});

test("a namespaced pair wants the namespace storage named up front", async () => {
  const dir = memoryDir();
  writePair(dir, "p-ns", { memoryIds: ["m-1", "m-2"], namespace: "team-a" });
  await assert.rejects(
    executeResolution(dir, storage, "p-ns", "keep-a"),
    /requires storageForNamespace for namespaced pairs/
  );
});

test("a pair that already settled answers with the verb that settled it", async () => {
  const dir = memoryDir();
  writePair(dir, "p-done", { memoryIds: ["m-1", "m-2"], resolution: "merge" });
  const got = await executeResolution(dir, storage, "p-done", "keep-a");
  assert.deepEqual(got, {
    pairId: "p-done",
    verb: "keep-a",
    affectedIds: [],
    message: 'Pair already resolved with verb "merge"',
  });
});

test("a needs-more-context pair is still actionable", async () => {
  const dir = memoryDir();
  writePair(dir, "p-deferred", { memoryIds: ["m-1", "m-2"], resolution: "needs-more-context" });
  // keep-a is valid for the kind, so the verb refusal must not fire; "already resolved"
  // must not fire either, or a future exemption in resolution.ts would pass silently
  const got = await executeResolution(dir, storage, "p-deferred", "keep-a");
  assert.equal((got.message ?? "").includes("not valid for"), false);
  assert.equal((got.message ?? "").includes("already resolved"), false);
});

test("a preference-drift item refuses a contradiction verb and names its own", async () => {
  const dir = memoryDir();
  writePair(dir, "p-kind", { memoryIds: ["m-1", "m-2"], kind: "preference-drift" });
  // SAFETY: "keep-a" is deliberately the wrong kind's verb; the gate must refuse it.
  const got = await executeResolution(dir, storage, "p-kind", "keep-a" as never);
  assert.deepEqual(got.affectedIds, []); // refused before anything was touched
  assert.match(got.message ?? "", /not valid for a preference-drift item\. Valid: keep, supersede, archive/);
});

test("a contradiction pair refuses a preference-drift verb and names its own", async () => {
  const dir = memoryDir();
  writePair(dir, "p-drift", { memoryIds: ["m-1", "witness"] }); // no kind: a contradiction item
  const got = await executeResolution(dir, storage, "p-drift", "keep");
  assert.match(
    got.message ?? "",
    /not valid for a contradiction item\. Valid: keep-a, keep-b, merge, both-valid, needs-more-context/
  );
});
