import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { droidInstallStep } from "./droid-mcp.js";

test("droidInstallStep rolls back this install's token when the mcp.json write fails", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-droid-step-"));
  // A file where ~/.factory must be a directory makes the write fail.
  fs.writeFileSync(path.join(home, ".factory"), "not a directory");
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  let rollbacks = 0;
  try {
    const result = droidInstallStep("tok", {}, () => {
      rollbacks++;
    });
    if (result.ok) assert.fail("the write into a non-directory must fail");
    assert.equal(rollbacks, 1);
    assert.match(result.errorMessage, /Token has been rolled back/);
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("droidInstallStep rejects a callback requiring a whole token store (#3538)", () => {
  // Compile-time contract only: tsc fails on an unused @ts-expect-error, so
  // the call below only has to type-check; it never runs.
  const call = () =>
    droidInstallStep(
      undefined,
      {},
      // @ts-expect-error rollback is bound to the installed token and receives no snapshot
      (store: { other: number }) => void store,
    );
  void call;
});
