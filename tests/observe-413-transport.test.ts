import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EngramAccessHttpServer } from "@remnic/core/access-http";
import type { EngramAccessService } from "../src/access-service.js";

// The observe worker posts transcript deltas through the daemon's real body
// reader. A message above the daemon's maxBodyBytes gets a 413 answered
// mid-read — the leftover request bytes make that socket un-reusable, and a
// keep-alive client that hands it to the NEXT batch loses the batch before
// it is ever read (the drain then stalls on its saved cursor). The real
// server and the real worker entry point are both in play here: the worker
// must still deliver the following batch.
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUNNER = path.join(ROOT, "packages/plugin-claude-code/hooks/bin/remnic-cc-hook.cjs");
const AUTH_TOKEN = "observe-413-transport-token";

test("observe drain: a fitting batch after a mid-body 413 still reaches the daemon", async () => {
  const observed: { sessionKey?: string; messages: { content: string }[] }[] = [];
  // SAFETY: the worker's request reaches only service.observe; every other
  // service member is unreachable in this test.
  const service = Object.assign({} as EngramAccessService, {
    observe: async (request: { sessionKey?: string; messages: { content: string }[] }) => {
      observed.push(request);
      return {};
    },
  });
  const server = new EngramAccessHttpServer({
    service,
    host: "127.0.0.1",
    port: 0,
    authToken: AUTH_TOKEN,
  });
  const started = await server.start();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-observe-413-"));
  try {
    const transcriptPath = path.join(home, "transcript.jsonl");
    const lines = [
      { type: "user", message: { role: "user", content: "first fitting message" } },
      { type: "assistant", message: { role: "assistant", content: "x".repeat(400 * 1024) } },
      { type: "user", message: { role: "user", content: "second fitting message" } },
    ];
    fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [RUNNER, "__observe-worker__"], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_STATE_HOME: path.join(home, "state"),
          REMNIC_DAEMON_URL: `http://127.0.0.1:${started.port}`,
          ENGRAM_DAEMON_URL: "",
          REMNIC_HOST: "",
          REMNIC_PORT: "",
          OPENCLAW_REMNIC_ACCESS_TOKEN: "",
          OPENCLAW_ENGRAM_ACCESS_TOKEN: "",
          REMNIC_AUTH_TOKEN: AUTH_TOKEN,
          ENGRAM_AUTH_TOKEN: "",
          REMNIC_HOOK_TOKEN: AUTH_TOKEN,
          REMNIC_NAMESPACE: "",
          ENGRAM_NAMESPACE: "",
          REMNIC_OBSERVE_RETRY: "0",
          REMNIC_OBSERVE_RETRY_MAX: "2",
          REMNIC_OBSERVE_DELAY_MS: "0",
          REMNIC_OBSERVE_RATE_LIMIT_DELAY_MS: "30000",
          REMNIC_OBSERVE_DRAIN_BUDGET_MS: "110000",
          // Unpinned so the oversized message earns one solo POST — that is
          // the request the daemon 413s mid-read.
          REMNIC_OBSERVE_SERVER_MAX_BODY_BYTES: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.on("close", (exitCode) => resolve(exitCode));
      child.stdin.end(JSON.stringify({ session_id: "s413", transcript_path: transcriptPath }));
    });
    assert.equal(code, 0);

    // Three transcript messages, two deliveries: the oversized middle one was
    // dropped after its solo 413, and the batch AFTER it still arrived —
    // the keep-alive-poisoned socket must not carry the follow-up POST.
    assert.equal(observed.length, 2);
    assert.equal(observed[0].messages.length, 1);
    assert.equal(observed[0].messages[0].content, "first fitting message");
    assert.equal(observed[1].messages.length, 1);
    assert.equal(observed[1].messages[0].content, "second fitting message");

    const cursor = path.join(home, "state", "remnic", "hooks", "remnic-cursor-s413");
    assert.equal(fs.readFileSync(cursor, "utf8").trim(), "3");
  } finally {
    await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
