import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EntityCanonicalIdMigrationRunner } from "./entity-canonical-id-migration-runner.js";

/**
 * A runner wired to a scripted fingerprint queue and a migrate spy. Reads
 * consume the queue in order; when it runs dry every read returns the settled
 * value (the store converged after the migration's own writes). `settle(fp)`
 * simulates the migration's writes landing: subsequent reads report `fp`.
 */
async function makeRunner(
  reads: string[],
  onRun?: (settle: (fp: string) => void) => void,
): Promise<{
  runner: EntityCanonicalIdMigrationRunner;
  calls: () => number;
  entitiesDir: string;
}> {
  const entitiesDir = await mkdtemp(path.join(os.tmpdir(), "remnic-runner-entities-"));
  let calls = 0;
  let settled: string | null = null;
  let last = "moving";
  const queue = [...reads];
  const runner = new EntityCanonicalIdMigrationRunner(
    () => true,
    async () => {
      calls += 1;
      onRun?.((fp) => {
        settled = fp;
      });
    },
    async () => {
      const value = queue.shift() ?? settled ?? last;
      last = value;
      return value;
    },
  );
  return { runner, calls: () => calls, entitiesDir };
}

/** First run completes and records the fingerprint it stabilized on; a stable unchanged fingerprint never re-runs. */
test("first run completes; stable unchanged fingerprint never re-runs", async () => {
  // Run 1: start s0; the migration's writes settle the store on s0, so the
  // post-run reads agree with the start (the void-return storage contract).
  const { runner, calls, entitiesDir } = await makeRunner(["s0"], (settle) => settle("s0"));
  await runner.begin(false, entitiesDir);
  await runner.finishBegin(false);
  await runner.drain();
  assert.equal(calls(), 1);
  await runner.triggerAfterUnlock();
  await runner.drain();
  assert.equal(calls(), 1);
});

/** Issue #3713: under sustained writes the fingerprint keeps moving between reads. Re-running the full migrate on every trigger re-contends the migration lock and starves drains — the runner must DEFER (skip the run) while the fingerprint is unstable; the reconcile marker survives and a later settled trigger reconciles. */
test("an unstable fingerprint after completion defers the re-run until it settles", async () => {
  // Read script, consumed in order:
  //   run 1: start s0; writes settle the store on s0 -> complete
  //   trigger 2 (sustained writes): start u1, stability u2 -> moving: defer
  //   trigger 3 (still moving): start u3, stability u4 -> defer again
  //   trigger 4 (settled): start s9, stability s9 -> reconcile run fires once,
  //     and the migration's writes settle the store on s9.
  let runs = 0;
  const reads: string[] = [
    "s0", "s0", "s0", // run 1: start s0, post-run s0 s0 (stable -> complete, fp s0)
    "u1", "u2", // trigger 2: start u1, stability u2 -> moving: defer
    "u3", "u4", // trigger 3: still moving -> defer again
    "s9", "s9", // trigger 4: settled -> reconcile run fires once, fp moves to s9
  ];
  const { runner, calls, entitiesDir } = await makeRunner(reads, () => {
    runs += 1;
  });
  await runner.begin(false, entitiesDir);
  await runner.finishBegin(false);
  await runner.drain();
  await runner.triggerAfterUnlock();
  await runner.drain();
  assert.equal(calls(), 1, "sustained writes: an unstable fingerprint must defer the re-run");
  await runner.triggerAfterUnlock();
  await runner.drain();
  assert.equal(calls(), 1, "still moving: defer again");
  await runner.triggerAfterUnlock();
  await runner.drain();
  assert.equal(calls(), 2, "once the fingerprint settles, the reconcile run fires exactly once");
  assert.equal(runs, 2);
});
