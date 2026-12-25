import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { readCalibrationCorrections } from "./calibration.js";

async function withCorrectionFile(body: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "calib-conf-"));
  try {
    fs.mkdirSync(path.join(dir, "facts", "2026-12-25"), { recursive: true });
    fs.writeFileSync(path.join(dir, "facts", "2026-12-25", "correction-conf-check.md"), body, "utf-8");
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const TEMPLATE = (confidence: string): string =>
  `---\nid: conf-check\nconfidence: ${confidence}\n---\n\nThe user wanted the long form of the answer and the model gave a stub.\n`;

test("a non-numeric frontmatter confidence falls back to the 0.9 default instead of NaN", async () => {
  await withCorrectionFile(TEMPLATE("high"), async (dir) => {
    const corrections = await readCalibrationCorrections(dir);
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0].confidence, 0.9);
    assert.ok(Number.isFinite(corrections[0].confidence));
  });
});

test("an out-of-range frontmatter confidence clamps into [0,1]", async () => {
  await withCorrectionFile(TEMPLATE("1.5"), async (dir) => {
    const corrections = await readCalibrationCorrections(dir);
    assert.equal(corrections[0].confidence, 1);
  });
  await withCorrectionFile(TEMPLATE("-0.3"), async (dir) => {
    const corrections = await readCalibrationCorrections(dir);
    assert.equal(corrections[0].confidence, 0);
  });
});

test("a well-formed frontmatter confidence passes through unchanged", async () => {
  await withCorrectionFile(TEMPLATE("0.75"), async (dir) => {
    const corrections = await readCalibrationCorrections(dir);
    assert.equal(corrections[0].confidence, 0.75);
  });
});
