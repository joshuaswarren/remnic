/**
 * Serve-command numeric flags refuse malformed input instead of rewriting it.
 *
 * `webdav-serve --port` and `access http-serve --port/--max-body-bytes` used
 * `parseInt` + a `Number.isFinite` fallback: `--port 43x` truncated to port 43
 * (a silent privileged bind), `--port abc` parsed to NaN and silently fell
 * back to the default port, and `--port 99999` passed an out-of-range bind
 * through. `parseBindPort` / `parsePositiveIntFlag` reject all of those; the
 * registered actions are driven here to prove the refusal happens before any
 * bind is attempted.
 */

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import {
  parseBindPort,
  parsePositiveIntFlag,
  registerCli,
  type CliApi,
  type CliCommand,
  type CliProgram,
} from "./cli.js";
import type { Orchestrator } from "./orchestrator.js";

test("parseBindPort accepts integers in [0, 65535] and falls back when absent", () => {
  assert.equal(parseBindPort(undefined, 4318), 4318);
  assert.equal(parseBindPort(null, 4318), 4318);
  assert.equal(parseBindPort("", 4318), 4318);
  assert.equal(parseBindPort("4318", 8080), 4318);
  assert.equal(parseBindPort("0", 8080), 0);
  assert.equal(parseBindPort("65535", 8080), 65535);
  assert.equal(parseBindPort(9100, 8080), 9100);
});

test("parseBindPort refuses truncation, garbage, and out-of-range values", () => {
  for (const bad of ["abc", "43x", "8080junk", "3.14", "-1", "65536", "99999", "NaN", "Infinity"]) {
    assert.throws(() => parseBindPort(bad, 4318), /integer from 0 to 65535/, `--port ${bad} must refuse`);
  }
});

test("parsePositiveIntFlag refuses malformed and nonpositive values", () => {
  assert.equal(parsePositiveIntFlag(undefined, 131072, "--max-body-bytes"), 131072);
  assert.equal(parsePositiveIntFlag("65536", 131072, "--max-body-bytes"), 65536);
  for (const bad of ["abc", "131072x", "0", "-5", "1.5", "NaN"]) {
    assert.throws(() => parsePositiveIntFlag(bad, 131072, "--max-body-bytes"), /positive integer/, `${bad} must refuse`);
  }
});

/** Recording commander stand-in (same shape as cli-wearables-fuse.test.ts). */
class RecCmd implements CliCommand {
  readonly children = new Map<string, RecCmd>();
  actionFn?: (...args: unknown[]) => Promise<void> | void;
  constructor(readonly rawName: string) {}
  description(): CliCommand {
    return this;
  }
  option(): CliCommand {
    return this;
  }
  requiredOption(): CliCommand {
    return this;
  }
  argument(): CliCommand {
    return this;
  }
  action(fn: (...args: unknown[]) => Promise<void> | void): CliCommand {
    this.actionFn = fn;
    return this;
  }
  command(name: string): CliCommand {
    const key = name.split(/\s+/)[0]!;
    const child = new RecCmd(name);
    this.children.set(key, child);
    return child;
  }
}

class RecProgram implements CliProgram {
  readonly root = new RecCmd("__program__");
  command(name: string): CliCommand {
    return this.root.command(name);
  }
}

function registeredCommand(...segments: string[]): RecCmd {
  const program = new RecProgram();
  const api: CliApi = { registerCli: (handler) => handler({ program }) };
  const orchestrator = {
    config: parseConfig({ memoryDir: path.join(os.tmpdir(), "remnic-serve-flag-test") }),
  };
  // SAFETY: registration reads only orchestrator.config; the serve actions
  // under test throw on the flag parse before they touch storage.
  registerCli(api, orchestrator as Orchestrator);
  let node: RecCmd | undefined = program.root.children.get(segments[0]!);
  for (const segment of segments.slice(1)) {
    node = node?.children.get(segment);
  }
  assert.ok(node?.actionFn, `engram ${segments.join(" ")} registered an action`);
  return node;
}

test("engram access http-serve refuses a malformed --port before binding", async () => {
  const serveCmd = registeredCommand("engram", "access", "http-serve");
  for (const port of ["abc", "43x", "65536", "99999"]) {
    await assert.rejects(async () => { await serveCmd.actionFn!({ port }); }, /integer from 0 to 65535/, `--port ${port} must refuse`);
  }
});

test("engram access http-serve refuses a malformed --max-body-bytes", async () => {
  const serveCmd = registeredCommand("engram", "access", "http-serve");
  for (const maxBodyBytes of ["abc", "131072x", "0"]) {
    await assert.rejects(async () => { await serveCmd.actionFn!({ maxBodyBytes }); }, /positive integer/, `--max-body-bytes ${maxBodyBytes} must refuse`);
  }
});

test("engram webdav-serve refuses a malformed --port before binding", async () => {
  const serveCmd = registeredCommand("engram", "webdav-serve");
  for (const port of ["abc", "8080junk", "65536"]) {
    await assert.rejects(
      async () => { await serveCmd.actionFn!({ allowlist: "/tmp/notes", port }); },
      /integer from 0 to 65535/,
      `--port ${port} must refuse`,
    );
  }
});
