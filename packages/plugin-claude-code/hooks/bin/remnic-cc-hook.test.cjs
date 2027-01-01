"use strict";

// Integration tests for the unified Claude Code hook runner (issue #1518).
// Each test spawns the real remnic-cc-hook.cjs against a mock Remnic HTTP
// server, with an isolated HOME/XDG_STATE_HOME, and asserts both the emitted
// hook JSON and the cursor/observe side effects. These tests cover the
// cross-platform failure classes called out in #1518:
//   - shell-metacharacter session ids are rejected (no shell injection vector)
//   - short prompts skipped, no-token skipped, dead-daemon guidance
//   - cursor retention on failed final flush (no data loss)
//   - payload via stdin (not env) so large edits do not E2BIG on Windows
//   - hooks.json uses exec form (command + args) so Windows works without
//     Git Bash and shell metacharacters in the plugin root cannot inject

const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const RUNNER = path.join(__dirname, "remnic-cc-hook.cjs");
// Shared runner source (issue #2483): implementation-detail assertions read
// the core, while behavioral tests spawn the wrapper entry (RUNNER).
const CORE = path.join(__dirname, "remnic-hook-core.cjs");

function startServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed = null;
      try {
        parsed = body ? JSON.parse(body) : null;
      } catch {
        parsed = body;
      }
      calls.push({ method: req.method, url: req.url, body: parsed });
      handler(req, res, parsed);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, calls });
    });
  });
}

function mkHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-cc-test-"));
  return dir;
}

// Async spawn (NOT spawnSync) so the in-process mock HTTP server's event loop
// stays free to answer the runner's requests while it runs.
function runHook(event, input, { port, home, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, event], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_STATE_HOME: path.join(home, "state"),
        REMNIC_HOST: "127.0.0.1",
        REMNIC_PORT: String(port),
        // Default to an env token unless a test overrides it. Every env name
        // resolveToken() consults is pinned here — including the canonical
        // REMNIC_AUTH_TOKEN / ENGRAM_AUTH_TOKEN pair — so a value inherited
        // from the parent shell (a developer or CI runner that authenticates
        // a local daemon) cannot leak through `...process.env` and make the
        // no-token path take a token (#1518 test isolation). Tests that want
        // a specific name set it through `env.extra`, which is spread last.
        OPENCLAW_REMNIC_ACCESS_TOKEN: env.token === null ? "" : env.token || "test-token",
        OPENCLAW_ENGRAM_ACCESS_TOKEN: "",
        REMNIC_AUTH_TOKEN: "",
        ENGRAM_AUTH_TOKEN: "",
        // Internal worker-propagation channel, not a user credential. Pinned
        // so an inherited value cannot reach the detached observe worker.
        REMNIC_HOOK_TOKEN: "",
        // Clear daemon URL env so a developer shell with REMNIC_DAEMON_URL
        // set can't route tests away from the mock server (the shared core
        // honors it since issue #2483). Tests that WANT a daemon URL
        // override it via env.extra (which spreads last).
        REMNIC_DAEMON_URL: "",
        ENGRAM_DAEMON_URL: "",
        // Clear the body-cap pin so a developer shell cannot flip the worker
        // between learn-and-try and trust-the-pin modes mid-suite.
        REMNIC_OBSERVE_SERVER_MAX_BODY_BYTES: "",
        // Deterministic observe drain + retry settings — an inherited
        // RETRY_MAX=0 would wedge the 429 fixture, and inherited
        // delay/budget values would shift every timing-sensitive test.
        REMNIC_OBSERVE_RETRY: "0",
        REMNIC_OBSERVE_RETRY_MAX: "2",
        REMNIC_OBSERVE_DELAY_MS: "0",
        REMNIC_OBSERVE_RATE_LIMIT_DELAY_MS: "30000",
        REMNIC_OBSERVE_DRAIN_BUDGET_MS: "110000",
        ...env.extra,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", () => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split("\n").filter(Boolean).pop());
      } catch {
        /* leave null */
      }
      resolve({ stdout, stderr, json });
    });
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

function transcript(home, messages) {
  const file = path.join(home, "transcript.jsonl");
  const lines = messages.map((m) => JSON.stringify({ type: m.role, message: { role: m.role, content: m.content } }));
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

function cursorPath(home, sessionId) {
  return path.join(home, "state", "remnic", "hooks", `remnic-cursor-${sessionId}`);
}

// ── session-start ──────────────────────────────────────────────────────────

test("session-start: healthy server returns recall context with codingContext cleared outside a repo", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "remembered preferences", count: 3, mode: "auto" }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
    assert.equal(json.continue, true);
    assert.match(json.hookSpecificOutput.additionalContext, /Remnic Memory Recall — 3 memories/);
    assert.match(json.hookSpecificOutput.additionalContext, /remembered preferences/);
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called");
    assert.equal(recall.body.mode, "auto");
    assert.equal(recall.body.topK, 12);
    // claude-code client id header
    assert.equal(recall.method, "POST");
    // Outside a git repo, codingContext is explicitly null (clears stale routing).
    assert.ok("codingContext" in recall.body);
    assert.equal(recall.body.codingContext, null);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: health probe carries the bearer token (auth-gated daemons)", async () => {
  const home = mkHome();
  let healthAuth = "unset";
  const { server, port } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") {
      healthAuth = req.headers.authorization || null;
      return res.writeHead(200).end("ok");
    }
    if (req.url === "/engram/v1/recall") {
      return res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ context: "ctx", count: 1, mode: "auto" }));
    }
    res.writeHead(404).end();
  });
  try {
    await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
    // Without this header an auth-gated daemon 401s the probe and the hook
    // reports "daemon not running", silently skipping recall/observe.
    assert.equal(healthAuth, "Bearer test-token");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: hung diagnostic /health does not stall the live probe (#3257)", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    // The expensive diagnostic route never answers; only /live is healthy.
    if (req.url === "/engram/v1/health") return;
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "live recall", count: 1, mode: "auto" }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
    assert.equal(json.continue, true);
    assert.match(json.hookSpecificOutput.additionalContext, /live recall/);
    assert.ok(calls.some((c) => c.url === "/engram/v1/recall"), "recall reached the daemon");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: 404 live falls back to legacy health within one budget", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(404).end();
    if (req.url === "/engram/v1/health") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "legacy recall", count: 1, mode: "auto" }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
    assert.equal(json.continue, true);
    assert.match(json.hookSpecificOutput.additionalContext, /legacy recall/);
    const probeUrls = calls.filter((c) => c.url === "/engram/v1/live" || c.url === "/engram/v1/health").map((c) => c.url);
    assert.deepEqual(probeUrls, ["/engram/v1/live", "/engram/v1/health"]);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: 503 live is a final answer with no legacy retry", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(503).end();
    // A 503 must NOT be re-probed on the legacy route, even when it would pass.
    if (req.url === "/engram/v1/health") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "ctx", count: 1, mode: "auto" }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
    assert.match(json.hookSpecificOutput.additionalContext, /daemon not running/);
    assert.ok(!calls.some((c) => c.url === "/engram/v1/recall"), "recall is skipped");
    assert.deepEqual(
      calls.filter((c) => c.url.startsWith("/engram/v1/")).map((c) => c.url),
      ["/engram/v1/live", "/engram/v1/live"],
    );
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: REMNIC_DAEMON_URL routes recall to the remote base URL (#2483)", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "remote recall", count: 1, mode: "auto" }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    // A full REMNIC_DAEMON_URL must take precedence over the (wrong) PORT —
    // the same remote/central-daemon contract the Codex runner has had since
    // #1571. Issue #2483: the Claude Code hook inherits it via the shared
    // core, so a Claude Code host can also reach a remote daemon over
    // Tailscale/LAN/VPN (plain or TLS).
    const { json } = await runHook(
      "session-start",
      { session_id: "remote-1", cwd: home },
      {
        port: 1, // deliberately unused; daemon URL wins
        home,
        env: { extra: { REMNIC_DAEMON_URL: `http://127.0.0.1:${port}` } },
      },
    );
    assert.equal(json.continue, true);
    assert.match(json.hookSpecificOutput.additionalContext, /remote recall/);
    assert.ok(
      calls.some((c) => c.url === "/engram/v1/recall"),
      "recall reached the REMNIC_DAEMON_URL host",
    );
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("recall body targets REMNIC_NAMESPACE when set, and omits namespace when unset", async () => {
  const mk = () =>
    startServer((req, res) => {
      if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
      if (req.url === "/engram/v1/recall") {
        return res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ context: "ctx", count: 1, mode: "auto" }));
      }
      res.writeHead(404).end();
    });

  // set → namespace travels in the request body (REST reads it from the body,
  // not a header; the "claude-code" client id otherwise resolves to the
  // adapter's own empty namespace and recall returns nothing).
  {
    const home = mkHome();
    const { server, port, calls } = await mk();
    try {
      await runHook(
        "session-start",
        { session_id: "s1", cwd: home },
        { port, home, env: { extra: { REMNIC_NAMESPACE: "team-shared" } } },
      );
      const recall = calls.find((c) => c.url === "/engram/v1/recall");
      assert.ok(recall, "recall was called");
      assert.equal(recall.body.namespace, "team-shared");
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  // unset → opt-in no-op, no namespace field (behaviour unchanged for existing users).
  // Explicitly clear both env vars so a value inherited from the developer's
  // shell (`...process.env`) can't leak in and make this path look "set".
  {
    const home = mkHome();
    const { server, port, calls } = await mk();
    try {
      await runHook(
        "session-start",
        { session_id: "s1", cwd: home },
        { port, home, env: { extra: { REMNIC_NAMESPACE: "", ENGRAM_NAMESPACE: "" } } },
      );
      const recall = calls.find((c) => c.url === "/engram/v1/recall");
      assert.ok(recall, "recall was called");
      assert.equal("namespace" in recall.body, false);
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("namespace targeting: ENGRAM_NAMESPACE fallback (recall) and observe body both honor it", async () => {
  // ENGRAM_NAMESPACE is the fallback when REMNIC_NAMESPACE is unset → recall body carries it.
  {
    const home = mkHome();
    const { server, port, calls } = await startServer((req, res) => {
      if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
      if (req.url === "/engram/v1/recall") {
        return res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ context: "ctx", count: 1, mode: "auto" }));
      }
      res.writeHead(404).end();
    });
    try {
      await runHook(
        "session-start",
        { session_id: "s1", cwd: home },
        { port, home, env: { extra: { REMNIC_NAMESPACE: "", ENGRAM_NAMESPACE: "legacy-ns" } } },
      );
      const recall = calls.find((c) => c.url === "/engram/v1/recall");
      assert.ok(recall, "recall was called");
      assert.equal(recall.body.namespace, "legacy-ns");
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  // observe uses the same httpPost path, so its body carries the namespace too.
  {
    const home = mkHome();
    const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
    try {
      const tpath = transcript(home, [
        { role: "user", content: "first" },
        { role: "assistant", content: "second" },
      ]);
      await runHook(
        "__observe-worker__",
        JSON.stringify({ session_id: "sObsNs", transcript_path: tpath }),
        { port, home, env: { extra: { REMNIC_NAMESPACE: "team-shared", ENGRAM_NAMESPACE: "" } } },
      );
      const observe = calls.find((c) => c.url === "/engram/v1/observe");
      assert.ok(observe, "observe was called");
      assert.equal(observe.body.namespace, "team-shared");
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("session-start: falls back to minimal mode when full recall fails", async () => {
  const home = mkHome();
  let recallHits = 0;
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      recallHits += 1;
      if (recallHits === 1) return res.writeHead(500).end("boom");
      return res.writeHead(200).end(JSON.stringify({ context: "fallback ctx", count: 1, mode: "minimal" }));
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
    assert.match(json.hookSpecificOutput.additionalContext, /minimal mode/);
    const recalls = calls.filter((c) => c.url === "/engram/v1/recall");
    assert.equal(recalls.length, 2);
    assert.equal(recalls[1].body.mode, "minimal");
    assert.equal(recalls[1].body.topK, 8);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: no token → claude-code install hint, no recall call", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    res.writeHead(200).end("{}");
  });
  try {
    const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home, env: { token: null } });
    assert.match(json.hookSpecificOutput.additionalContext, /no auth token/);
    assert.match(json.hookSpecificOutput.additionalContext, /claude-code/);
    assert.equal(calls.filter((c) => c.url === "/engram/v1/recall").length, 0);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: dead daemon → distinct daemon-not-running message", async () => {
  const home = mkHome();
  // Use a port with no listener to simulate a dead daemon.
  const dead = await startServer(() => {});
  const port = dead.port;
  dead.server.close();
  await new Promise((r) => setTimeout(r, 50));
  const { json } = await runHook("session-start", { session_id: "s1", cwd: home }, { port, home });
  assert.match(json.hookSpecificOutput.additionalContext, /daemon not running/);
  fs.rmSync(home, { recursive: true, force: true });
});

// ── user-prompt-recall ─────────────────────────────────────────────────────

test("user-prompt-recall: short prompt is skipped with bare continue", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const { json } = await runHook("user-prompt-recall", { session_id: "s1", prompt: "hi there" }, { port, home });
    assert.deepEqual(json, { continue: true });
    assert.equal(calls.length, 0);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("user-prompt-recall: no token → bare continue, no banner, no call", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const { json } = await runHook(
      "user-prompt-recall",
      { session_id: "s1", prompt: "this is a sufficiently long prompt" },
      { port, home, env: { token: null } },
    );
    assert.deepEqual(json, { continue: true });
    assert.equal(calls.length, 0);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("user-prompt-recall: non-agy host ignores invocationNum > 0 and keeps default output", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "still recalled on non-agy", count: 1 }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook(
      "user-prompt-recall",
      { session_id: "s1", invocationNum: 1, prompt: "please check the non agy invocation handling" },
      { port, home },
    );
    assert.equal(json.continue, true);
    assert.equal(json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(json.hookSpecificOutput.additionalContext, /still recalled on non-agy/);
    assert.equal(calls.filter((c) => c.url === "/engram/v1/recall").length, 1);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("user-prompt-recall: long prompt injects <remnic-memory> context", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200).end(JSON.stringify({ context: "rel ctx", count: 2 }));
    }
    res.writeHead(404).end();
  });
  try {
    const { json } = await runHook(
      "user-prompt-recall",
      { session_id: "s1", prompt: "please recall the deployment decisions we made" },
      { port, home },
    );
    assert.match(json.hookSpecificOutput.additionalContext, /<remnic-memory count="2">/);
    assert.equal(calls[0].body.mode, "minimal");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── post-tool-observe ──────────────────────────────────────────────────────

test("observe worker: advances cursor only after a successful observe", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
    ]);
    await runHook(
      "__observe-worker__",
      JSON.stringify({ session_id: "sObs", transcript_path: tpath }),
      { port, home },
    );
    const observe = calls.find((c) => c.url === "/engram/v1/observe");
    assert.ok(observe, "observe was called");
    assert.equal(observe.body.messages.length, 2);
    assert.equal(fs.readFileSync(cursorPath(home, "sObs"), "utf8").trim(), "2");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("observe worker: does NOT advance the cursor when observe fails", async () => {
  const home = mkHome();
  const { server, port } = await startServer((req, res) => {
    if (req.url === "/engram/v1/observe") return res.writeHead(500).end("boom");
    res.writeHead(200).end("{}");
  });
  try {
    const tpath = transcript(home, [{ role: "user", content: "only" }]);
    await runHook(
      "__observe-worker__",
      JSON.stringify({ session_id: "sFail", transcript_path: tpath }),
      { port, home },
    );
    assert.equal(fs.existsSync(cursorPath(home, "sFail")), false, "cursor must not be written on failure");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("observe worker: shell-metacharacter session id is rejected (no injection vector)", async () => {
  // A session id containing shell metacharacters must NOT reach the observe
  // endpoint or the cursor filesystem path. The runner validates the id
  // charset so a malicious payload field can never become a path traversal
  // or a shell argument even if a future caller regresses to shell=true.
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [{ role: "user", content: "x" }]);
    await runHook(
      "__observe-worker__",
      JSON.stringify({ session_id: "s; rm -rf /", transcript_path: tpath }),
      { port, home },
    );
    assert.equal(calls.filter((c) => c.url === "/engram/v1/observe").length, 0, "no observe for invalid session id");
    assert.equal(
      fs.existsSync(cursorPath(home, "s; rm -rf /")),
      false,
      "no cursor file written for invalid session id",
    );
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: foreground emits continue immediately", async () => {
  const home = mkHome();
  const { server, port } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [{ role: "user", content: "x" }]);
    const { json } = await runHook("post-tool-observe", { session_id: "sPt", transcript_path: tpath }, { port, home });
    assert.deepEqual(json, { continue: true });
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: worker payload travels via STDIN, not the environment", async () => {
  // Windows caps the environment block at ~32 KB. Large PostToolUse payloads
  // (big file edits) would E2BIG; the worker reads stdin instead. We assert
  // the source rather than running an E2BIG payload because reproducing the
  // limit cross-platform is impractical.
  const src = fs.readFileSync(CORE, "utf8");
  assert.doesNotMatch(
    src,
    /REMNIC_HOOK_INPUT:\s*rawInput/,
    "foreground hook must NOT propagate the payload via env (E2BIG on Windows)",
  );
  assert.match(
    src,
    /child\.stdin\.end\(rawInput\)/,
    "foreground hook must write the payload to the worker's stdin",
  );
});

test("unknown event fails open with continue", async () => {
  const home = mkHome();
  const { server, port } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const { json } = await runHook("bogus-event", {}, { port, home });
    assert.deepEqual(json, { continue: true });
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── session-end ────────────────────────────────────────────────────────────

test("session-end: retains the cursor when the final flush fails (no data loss)", async () => {
  const home = mkHome();
  const { server, port } = await startServer((req, res) => {
    if (req.url === "/engram/v1/observe") return res.writeHead(503).end("down");
    res.writeHead(200).end("{}");
  });
  try {
    const tpath = transcript(home, [{ role: "user", content: "pending tail" }]);
    fs.mkdirSync(path.join(home, "state", "remnic", "hooks"), { recursive: true });
    fs.writeFileSync(cursorPath(home, "sEnd"), "0\n");
    const { json } = await runHook("session-end", { session_id: "sEnd", transcript_path: tpath }, { port, home });
    assert.equal(json.continue, true);
    // Cursor must be RETAINED for retry — the regression this fixes.
    assert.equal(fs.existsSync(cursorPath(home, "sEnd")), true, "cursor retained after failed flush");
    assert.equal(fs.readFileSync(cursorPath(home, "sEnd"), "utf8").trim(), "0");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-end: removes the cursor after a successful final flush", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [{ role: "user", content: "pending tail" }]);
    fs.mkdirSync(path.join(home, "state", "remnic", "hooks"), { recursive: true });
    fs.writeFileSync(cursorPath(home, "sEnd2"), "0\n");
    await runHook("session-end", { session_id: "sEnd2", transcript_path: tpath }, { port, home });
    assert.ok(calls.find((c) => c.url === "/engram/v1/observe"), "final flush observed");
    assert.equal(fs.existsSync(cursorPath(home, "sEnd2")), false, "cursor cleared after successful flush");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-end: skips final flush via a symlinked cursor (state hardening)", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const stateDir = path.join(home, "state", "remnic", "hooks");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const cursor = cursorPath(home, "sUnsafe");
    const symTarget = path.join(home, "target.txt");
    fs.writeFileSync(symTarget, "unchanged\n");
    fs.symlinkSync(symTarget, cursor);
    const tpath = transcript(home, [{ role: "user", content: "would-be-pending" }]);
    await runHook("session-end", { session_id: "sUnsafe", transcript_path: tpath }, { port, home });
    assert.equal(calls.filter((c) => c.url === "/engram/v1/observe").length, 0);
    assert.equal(fs.readFileSync(symTarget, "utf8"), "unchanged\n");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── token resolution ───────────────────────────────────────────────────────

test("token resolution: claude-code connector wins over openclaw in tokens.json", async () => {
  const home = mkHome();
  fs.mkdirSync(path.join(home, ".remnic"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".remnic", "tokens.json"),
    JSON.stringify({
      tokens: [
        { connector: "openclaw", token: "openclaw-tok" },
        { connector: "claude-code", token: "cc-tok" },
      ],
    }),
  );
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") return res.writeHead(200).end("{}");
    res.writeHead(200).end("{}");
  });
  try {
    // No env token — must come from tokens.json.
    await runHook(
      "session-start",
      { session_id: "sTok", cwd: home },
      { port, home, env: { token: null } },
    );
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called using the tokens.json credential");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("token resolution: legacy ~/.engram/tokens.json is the read fallback", async () => {
  const home = mkHome();
  fs.mkdirSync(path.join(home, ".engram"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".engram", "tokens.json"),
    JSON.stringify({ tokens: [{ connector: "openclaw", token: "legacy-tok" }] }),
  );
  const { server, port, calls } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") return res.writeHead(200).end("{}");
    res.writeHead(200).end("{}");
  });
  try {
    await runHook(
      "session-start",
      { session_id: "sLeg", cwd: home },
      { port, home, env: { token: null } },
    );
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called using the legacy engram token store");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// The documented standalone-server setup (docs/guides/standalone-server.md,
// README) authenticates the daemon with REMNIC_AUTH_TOKEN and never mints a
// connector token, so nothing lands in ~/.remnic/tokens.json and none of the
// OPENCLAW_* names are set. Before the canonical pair was added to
// resolveToken(), that shape sent an unauthenticated health probe, took a 401,
// and reported "daemon not running" — silently skipping recall and observe.
function authEnvServer() {
  const seen = { health: "unset", recall: "unset" };
  return startServer((req, res) => {
    if (req.url === "/engram/v1/live") {
      seen.health = req.headers.authorization || null;
      return res.writeHead(200).end("ok");
    }
    if (req.url === "/engram/v1/recall") {
      seen.recall = req.headers.authorization || null;
      return res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ context: "ctx", count: 1, mode: "auto" }));
    }
    res.writeHead(404).end();
  }).then((started) => ({ ...started, seen }));
}

for (const name of ["REMNIC_AUTH_TOKEN", "ENGRAM_AUTH_TOKEN"]) {
  test(`token resolution: ${name} authenticates health and recall (no token store)`, async () => {
    const home = mkHome();
    const { server, port, seen } = await authEnvServer();
    try {
      const res = await runHook(
        "session-start",
        { session_id: "sEnv", cwd: home },
        { port, home, env: { token: null, extra: { [name]: "operator-secret" } } },
      );
      assert.equal(seen.health, "Bearer operator-secret");
      assert.equal(seen.recall, "Bearer operator-secret");
      assert.doesNotMatch(
        res.json.hookSpecificOutput.additionalContext,
        /daemon not running/,
        "an authenticated daemon must not be reported as down",
      );
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

test("token resolution: OPENCLAW_REMNIC_ACCESS_TOKEN outranks REMNIC_AUTH_TOKEN", async () => {
  const home = mkHome();
  const { server, port, seen } = await authEnvServer();
  try {
    await runHook(
      "session-start",
      { session_id: "sPrec", cwd: home },
      { port, home, env: { token: "connector-tok", extra: { REMNIC_AUTH_TOKEN: "operator-secret" } } },
    );
    // Both are current names; the connector-scoped one stays first, so an
    // install that already worked keeps its existing credential.
    assert.equal(seen.health, "Bearer connector-tok");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("token resolution: REMNIC_AUTH_TOKEN outranks the legacy OPENCLAW_ENGRAM_ACCESS_TOKEN", async () => {
  const home = mkHome();
  const { server, port, seen } = await authEnvServer();
  try {
    await runHook(
      "session-start",
      { session_id: "sLegacyPrec", cwd: home },
      {
        port,
        home,
        env: {
          token: null,
          extra: {
            OPENCLAW_ENGRAM_ACCESS_TOKEN: "stale-legacy-tok",
            REMNIC_AUTH_TOKEN: "operator-secret",
          },
        },
      },
    );
    // Primary-before-legacy (AGENTS.md §9). A migrated deployment often still
    // exports the pre-rename alias; if that stale value outranked the token
    // the daemon actually runs with, the probe would 401 and land back on
    // "daemon not running".
    assert.equal(seen.health, "Bearer operator-secret");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("token resolution: tokens.json still outranks REMNIC_AUTH_TOKEN", async () => {
  const home = mkHome();
  fs.mkdirSync(path.join(home, ".remnic"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".remnic", "tokens.json"),
    JSON.stringify({ tokens: [{ connector: "claude-code", token: "cc-tok" }] }),
  );
  const { server, port, seen } = await authEnvServer();
  try {
    await runHook(
      "session-start",
      { session_id: "sStore", cwd: home },
      { port, home, env: { token: null, extra: { REMNIC_AUTH_TOKEN: "operator-secret" } } },
    );
    assert.equal(seen.health, "Bearer cc-tok");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── hooks.json Windows parity ─────────────────────────────────────────────

test("hooks.json: every event uses cross-platform exec form with ${CLAUDE_PLUGIN_ROOT} (#1518)", () => {
  const cfg = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "hooks.json"), "utf8"),
  );
  const eventToHookName = (event) => {
    switch (event) {
      case "SessionStart": return "session-start";
      case "PostToolUse": return "post-tool-observe";
      case "UserPromptSubmit": return "user-prompt-recall";
      default: throw new Error(`unexpected event ${event}`);
    }
  };
  for (const event of ["SessionStart", "PostToolUse", "UserPromptSubmit"]) {
    const matchers = cfg.hooks[event] || [];
    for (const matcher of matchers) {
      for (const hook of matcher.hooks) {
        // Claude Code hooks do not support `commandWindows` (that field is
        // specific to the Codex plugin loader). The documented cross-
        // platform shape is exec form: `command: "node"` with an `args`
        // vector pointing at the runner. `node.exe` is a real binary on
        // Windows, so the same entry works on every platform without a
        // shell, without Git Bash, and without `.sh`/`.ps1` dispatch.
        // Each `args` element is passed verbatim (no shell tokenization),
        // so a plugin root containing spaces or metacharacters such as `$`
        // or backticks cannot be re-interpreted by a shell.
        assert.equal(
          hook.command,
          "node",
          `${event}.command must be the bare executable "node" (exec form)`,
        );
        assert.ok(
          Array.isArray(hook.args) && hook.args.length >= 2,
          `${event} must declare an args vector [runner, event-name]`,
        );
        assert.ok(
          typeof hook.args[0] === "string" &&
            hook.args[0].startsWith("${CLAUDE_PLUGIN_ROOT}/hooks/bin/remnic-cc-hook.cjs"),
          `${event}.args[0] must point at the bundled runner via \${CLAUDE_PLUGIN_ROOT}, got: ${hook.args && hook.args[0]}`,
        );
        assert.equal(hook.args[1], eventToHookName(event),
          `${event}.args[1] must be the hook event name`);
        // The shell-form fields must NOT be present: no `commandWindows`
        // (unsupported by Claude Code), and `command` must not be a shell
        // string that would let a shell re-tokenize the plugin root.
        assert.ok(
          hook.commandWindows === undefined,
          `${event} must not declare commandWindows (Claude Code ignores it; exec form is the cross-platform path)`,
        );
      }
    }
  }
});

test("plugin.json: manifest conforms to the Claude Code plugin schema (author is an object)", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "..", ".claude-plugin", "plugin.json"), "utf8"),
  );
  // Claude Code's plugin-manifest validator rejects a string `author`
  // ("Invalid input: expected object, received string"), which blocks
  // installing this plugin from a Claude Code marketplace. `author` must be an
  // object carrying at least a `name`.
  assert.equal(typeof manifest.author, "object", "author must be an object, not a string");
  assert.ok(manifest.author !== null && !Array.isArray(manifest.author), "author must be a plain object");
  assert.equal(typeof manifest.author.name, "string", "author.name must be a string");
  assert.ok(manifest.author.name.length > 0, "author.name must be non-empty");
  // Sanity-check the other required identity fields while we're here.
  assert.equal(typeof manifest.name, "string", "name must be a string");
  assert.equal(typeof manifest.version, "string", "version must be a string");
});

test("runner source: payload fields never reach a shell — spawn uses fixed argv (#1518 guard shell interpolation)", () => {
  const src = fs.readFileSync(CORE, "utf8");
  // Every spawn/spawnSync must use a fixed literal argument array, never a
  // string command, so a payload value (session id, cwd, transcript path,
  // prompt, tool name) cannot achieve command injection.
  assert.doesNotMatch(
    src,
    /spawn(Sync)?\(\s*`/m,
    "spawn/spawnSync must never take a template-literal command (shell injection risk)",
  );
  assert.doesNotMatch(
    src,
    /execFileSync\(\s*`|exec\(\s*`/m,
    "exec/execFileSync must never take a template-literal command",
  );
  // Confirm the daemon-start + migration loops pre-check PATH with onPath()
  // (.cmd/.exe-aware) so the remnic→engram fallthrough happens, and launch
  // through a shell on Windows so `.cmd` npm shims actually run.
  const onPathHits = (src.match(/onPath\(bin\)/g) || []).length;
  assert.ok(onPathHits >= 2, "both migration and daemon-start loops must PATH-gate with onPath()");
  assert.match(
    src,
    /shell:\s*process\.platform === "win32"/,
    "CLI launches must use a shell on Windows so .cmd shims run",
  );
});

test("runner source: stdin is the single payload source — no env-var override", () => {
  const src = fs.readFileSync(CORE, "utf8");
  assert.doesNotMatch(
    src,
    /process\.env\.REMNIC_HOOK_INPUT/,
    "readStdin must not consult REMNIC_HOOK_INPUT (env-leak override risk)",
  );
});

test("runner source: path inputs are type-validated before use (#1518 validate path types)", () => {
  const src = fs.readFileSync(CORE, "utf8");
  // cwd / transcript_path are coerced via `input.X || ""` so an unexpected
  // non-string payload field (number, object, array) cannot reach fs / git
  // and throw an opaque error or, worse, be coerced by Node to a path.
  assert.match(src, /const cwd = input\.cwd \|\| ""/, "cwd must be defaulted to empty string");
  assert.match(
    src,
    /const transcriptPath = input\.transcript_path \|\| input\.transcriptPath \|\| ""/,
    "transcript_path must be defaulted to empty string (camelCase fallback allowed, snake_case wins)",
  );
});

test("token resolution: REMNIC_AUTH_TOKEN outranks ENGRAM_AUTH_TOKEN when both are set", async () => {
  const home = mkHome();
  const { server, port, seen } = await authEnvServer();
  try {
    await runHook(
      "session-start",
      { session_id: "sBothCanonical", cwd: home },
      {
        port,
        home,
        env: {
          token: null,
          extra: { REMNIC_AUTH_TOKEN: "current-tok", ENGRAM_AUTH_TOKEN: "legacy-tok" },
        },
      },
    );
    assert.equal(seen.health, "Bearer current-tok");
    assert.equal(seen.recall, "Bearer current-tok");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("health probe uses the same bearer as the operation it gates", async () => {
  const home = mkHome();
  const { server, port, seen } = await authEnvServer();
  try {
    // REMNIC_HOOK_TOKEN is the detached observe worker's internal propagation
    // channel; the foreground handlers never read it. If the probe consulted
    // it, an inherited value would authenticate health with one bearer while
    // recall sent another — a false "healthy" followed by a 401, or the
    // reverse. Probe and operation must carry one snapshot.
    await runHook(
      "session-start",
      { session_id: "sSnapshot", cwd: home },
      { port, home, env: { extra: { REMNIC_HOOK_TOKEN: "inherited-worker-tok" } } },
    );
    assert.equal(seen.health, "Bearer test-token");
    assert.equal(seen.recall, seen.health);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: a message past the batch target still posts solo (#3799)", async () => {
  // 120 KiB exceeds the 96 KiB batching target but fits the daemon's
  // 128 KiB body cap alone — it goes in its own request, not the drop bin.
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const big = "y".repeat(120 * 1024);
    const tpath = transcript(home, [
      { role: "user", content: "small one" },
      { role: "assistant", content: big },
      { role: "user", content: "small two" },
    ]);
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: "sSoloOversize", transcript_path: tpath },
      { port, home },
    );
    assert.equal(json.continue, true);
    const cursor = () =>
      fs.existsSync(cursorPath(home, "sSoloOversize"))
        ? Number(fs.readFileSync(cursorPath(home, "sSoloOversize"), "utf8"))
        : 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && cursor() < 3) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    const posted = observes.reduce((n, c) => n + (c.body?.messages?.length ?? 0), 0);
    assert.equal(posted, 3, "all three messages post");
    const solo = observes.find((c) =>
      (c.body?.messages ?? []).some(
        (m) => Buffer.byteLength(JSON.stringify(m)) > 96 * 1024,
      ),
    );
    assert.ok(solo, "the over-target message gets its own request");
    assert.equal(solo.body.messages.length, 1);
    assert.equal(cursor(), 3, "cursor advances past the solo message");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: a single oversized message is dropped, not wedged (#10689)", async () => {
  // One message alone past the daemon's body cap can never be accepted;
  // the worker logs the drop, posts the rest, and advances the cursor past it.
  // The cap is pinned at the 128 KiB default so the drop is taken without a
  // doomed solo POST (the learn path has its own tests below).
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [
      { role: "user", content: "small one" },
      { role: "assistant", content: "y".repeat(160 * 1024) },
      { role: "user", content: "small two" },
    ]);
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: "sOversize", transcript_path: tpath },
      { port, home, env: { extra: { REMNIC_OBSERVE_SERVER_MAX_BODY_BYTES: "131072" } } },
    );
    assert.equal(json.continue, true);
    const cursor = () =>
      fs.existsSync(cursorPath(home, "sOversize"))
        ? Number(fs.readFileSync(cursorPath(home, "sOversize"), "utf8"))
        : 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && cursor() < 3) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    const posted = observes.reduce((n, c) => n + (c.body?.messages?.length ?? 0), 0);
    assert.equal(posted, 2, "the oversized message is dropped; the small ones post");
    assert.equal(cursor(), 3, "cursor advances past the dropped message");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: a drop-only delta still checkpoints the cursor (#3799)", async () => {
  // When every unread message is over the solo cap the worker posts nothing,
  // but the cursor must still advance — a later worker must not re-read and
  // re-log the same drops. Cap pinned so the drops need no doomed solos.
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [
      { role: "assistant", content: "x".repeat(140 * 1024) },
      { role: "assistant", content: "z".repeat(150 * 1024) },
    ]);
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: "sDropOnly", transcript_path: tpath },
      { port, home, env: { extra: { REMNIC_OBSERVE_SERVER_MAX_BODY_BYTES: "131072" } } },
    );
    assert.equal(json.continue, true);
    const cursor = () =>
      fs.existsSync(cursorPath(home, "sDropOnly"))
        ? Number(fs.readFileSync(cursorPath(home, "sDropOnly"), "utf8"))
        : 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && cursor() < 2) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    assert.equal(observes.length, 0, "nothing postable — no observe calls");
    assert.equal(cursor(), 2, "cursor advances past both dropped messages");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: an unpinned cap tries an oversized message solo (#3799)", async () => {
  // With no pinned limit the worker cannot know server.maxBodyBytes — a
  // message over the 128 KiB default still earns one solo request, and a
  // daemon configured wider accepts it instead of losing the observation.
  const home = mkHome();
  const { server, port, calls } = await startServer((req, res) => res.writeHead(200).end("{}"));
  try {
    const tpath = transcript(home, [
      { role: "user", content: "small one" },
      { role: "assistant", content: "y".repeat(160 * 1024) },
      { role: "user", content: "small two" },
    ]);
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: "sWideDaemon", transcript_path: tpath },
      { port, home },
    );
    assert.equal(json.continue, true);
    const cursor = () =>
      fs.existsSync(cursorPath(home, "sWideDaemon"))
        ? Number(fs.readFileSync(cursorPath(home, "sWideDaemon"), "utf8"))
        : 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && cursor() < 3) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    const posted = observes.reduce((n, c) => n + (c.body?.messages?.length ?? 0), 0);
    assert.equal(posted, 3, "the wider daemon accepts the oversized solo");
    const solo = observes.find((c) =>
      (c.body?.messages ?? []).some(
        (m) => Buffer.byteLength(JSON.stringify(m)) > 128 * 1024,
      ),
    );
    assert.ok(solo, "the over-default message got its own request");
    assert.equal(solo.body.messages.length, 1);
    assert.equal(cursor(), 3, "cursor advances past the delivered solo");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: a 413 teaches the worker the daemon's real cap (#3799)", async () => {
  // The mock daemon caps bodies at 64 KiB — under the 96 KiB batch target.
  // The first batch 413s, the worker learns the ceiling, rebuilds smaller,
  // and a message that cannot fit even solo drops without a second POST.
  const home = mkHome();
  const acceptedBodies = [];
  let rejected = 0;
  const { server, port, calls } = await startServer((req, res, parsed) => {
    if (Number(req.headers["content-length"] || 0) > 64 * 1024) {
      rejected += 1;
      res.writeHead(413).end("{}");
      return;
    }
    acceptedBodies.push(parsed);
    res.writeHead(200).end("{}");
  });
  try {
    const tpath = transcript(home, [
      { role: "user", content: "a".repeat(40 * 1024) },
      { role: "user", content: "b".repeat(40 * 1024) },
      { role: "assistant", content: "y".repeat(100 * 1024) },
      { role: "user", content: "c".repeat(40 * 1024) },
    ]);
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: "sNarrowDaemon", transcript_path: tpath },
      { port, home },
    );
    assert.equal(json.continue, true);
    const cursor = () =>
      fs.existsSync(cursorPath(home, "sNarrowDaemon"))
        ? Number(fs.readFileSync(cursorPath(home, "sNarrowDaemon"), "utf8"))
        : 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && cursor() < 4) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    const posted = acceptedBodies.reduce(
      (n, b) => n + (b?.messages?.length ?? 0),
      0,
    );
    assert.ok(rejected >= 1, "at least one batch 413d before the rebuild");
    assert.ok(observes.length > 0);
    assert.equal(posted, 3, "the fitting messages post under the learned cap");
    assert.equal(cursor(), 4, "cursor advances past the dropped oversized message");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: a 429 resumes from the checkpoint via a detached retry (#3799)", async () => {
  // First batch drains, the daemon rate-limits the second, and the worker
  // exits — the detached retry (delayed outside the lock) finishes the tail
  // without waiting for another hook event.
  const home = mkHome();
  let observeCalls = 0;
  let quotaOpensAt = 0;
  const { server, port, calls } = await startServer((req, res) => {
    observeCalls += 1;
    // Same wire shape as the daemon's write_rate_limited: the retry delay
    // comes from the server's declared window. The mock enforces it — a
    // retry that arrives early, or only after the client fallback, cannot
    // slip the same assertions as the correct implementation.
    if (observeCalls === 2 || (quotaOpensAt > 0 && Date.now() < quotaOpensAt)) {
      quotaOpensAt = Date.now() + 250;
      res
        .writeHead(429)
        .end('{"error":"write_rate_limited","details":{"retryAfterMs":250}}');
      return;
    }
    res.writeHead(200).end("{}");
  });
  try {
    // Three ~60 KiB messages: batch 1 posts msg1 (+ partial), the split
    // second batch earns the 429, the retry posts what remains.
    const tpath = transcript(home, [
      { role: "user", content: "a".repeat(60 * 1024) },
      { role: "assistant", content: "b".repeat(60 * 1024) },
      { role: "user", content: "c".repeat(60 * 1024) },
    ]);
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: "sRateLimited", transcript_path: tpath },
      {
        port,
        home,
        // The fallback is deliberately far from the server hint: an
        // implementation that ignores retryAfterMs waits 60s and misses
        // the poll deadline, and one that ignores both retries inside the
        // quota window and keeps getting 429s.
        env: { extra: { REMNIC_OBSERVE_RATE_LIMIT_DELAY_MS: "60000" } },
      },
    );
    assert.equal(json.continue, true);
    const cursor = () =>
      fs.existsSync(cursorPath(home, "sRateLimited"))
        ? Number(fs.readFileSync(cursorPath(home, "sRateLimited"), "utf8"))
        : 0;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && cursor() < 3) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(cursor(), 3, "the detached retry finishes the tail");
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    const posted = observes.reduce((n, c) => n + (c.body?.messages?.length ?? 0), 0);
    assert.equal(posted, 4, "one batch is posted twice (pre- and post-429)");
    assert.ok(observeCalls >= 3, "429 then a successful retry");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
