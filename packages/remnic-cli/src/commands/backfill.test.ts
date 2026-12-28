/**
 * `remnic backfill` CLI dispatch regressions (Workbook #191 / #15269): the
 * command reaches its handler through main()'s switch and the --dir/--source
 * flags flow into the core planner.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

import { runCli } from "../run-cli.js";

let tempHome = "";
let originalHome: string | undefined;

before(async () => {
  originalHome = process.env.HOME;
  tempHome = await mkdtemp(path.join(os.tmpdir(), "remnic-backfill-cli-home-"));
  process.env.HOME = tempHome;
});

after(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(tempHome, { recursive: true, force: true });
});

const CLAUDE_TRANSCRIPT = [
  JSON.stringify({
    type: "user",
    sessionId: "s-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: "Which editor do I use?" },
  }),
  JSON.stringify({
    type: "assistant",
    sessionId: "s-1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "You use Neovim." }] },
  }),
].join("\n");

test("remnic backfill --dry-run dispatches through main() and plans a session", async () => {
  const dir = await mkdtemp(path.join(tempHome, "bf-"));
  try {
    await writeFile(
      path.join(dir, "remnic.config.json"),
      JSON.stringify({ memoryDir: path.join(dir, "memory") }),
      "utf8",
    );
    const logs = path.join(dir, "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(logs, "s-1.jsonl"), CLAUDE_TRANSCRIPT, "utf8");

    const result = await runCli(
      ["backfill", "--source", "claude", "--dir", logs, "--dry-run"],
      { cwd: dir },
    );
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /backfill dry run/);
    assert.match(result.stdout, /1 session\(s\), 2 turn\(s\) to replay/);
    assert.match(result.stdout, /claude s-1: 2 turn\(s\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remnic backfill --help prints usage instead of the catch-all banner", async () => {
  const dir = await mkdtemp(path.join(tempHome, "bf-help-"));
  try {
    const result = await runCli(["backfill", "--help"], { cwd: dir });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /remnic backfill \[options\]/);
    assert.equal(result.stdout.includes("remnic — Remnic memory CLI"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
