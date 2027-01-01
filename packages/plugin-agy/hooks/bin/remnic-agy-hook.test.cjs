"use strict";

// Integration tests for the unified Antigravity CLI (agy) hook runner.
// Each test spawns the real remnic-agy-hook.cjs against a mock Remnic HTTP
// server, with an isolated HOME/XDG_STATE_HOME and a synthetic ATIF
// transcript, and asserts both the emitted hook JSON and the
// cursor/observe side effects. Antigravity-specific coverage:
//   - ATIF transcript parsing (steps/source/tool_calls/observation)
//   - transcript_path derived from session_id when the payload omits it
//   - Stop (no SessionEnd/PreCompact/PostCompaction events on agy) → final flush
//   - cwd recovered from AGY_PROJECT_DIR when the payload omits it

const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

function isString(v) {
  return Object.prototype.toString.call(v) === "[object String]";
}

// Antigravity CLI parses hook stdout strictly with protojson and rejects
// unknown keys such as "continue" or "hookSpecificOutput".
function assertAgyNoop(json) {
  assert.deepEqual(json, {});
}

function assertAgyInject(json) {
  assert.deepEqual(Object.keys(json), ["injectSteps"]);
  assert.ok(Array.isArray(json.injectSteps) && json.injectSteps.length === 1);
  assert.deepEqual(Object.keys(json.injectSteps[0]), ["systemMessage"]);
  assert.deepEqual(Object.keys(json.injectSteps[0].systemMessage), ["systemMessage"]);
  const text = json.injectSteps[0].systemMessage.systemMessage;
  assert.ok(isString(text) && text.length > 0, "injected systemMessage must be a non-empty string");
  return text;
}

const RUNNER = path.join(__dirname, "remnic-agy-hook.cjs");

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
  return fs.mkdtempSync(path.join(os.tmpdir(), "remnic-agy-test-"));
}

function runHook(event, input, { port, home, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, event], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_STATE_HOME: path.join(home, "state"),
        XDG_DATA_HOME: path.join(home, "data"),
        REMNIC_HOST: "127.0.0.1",
        REMNIC_PORT: String(port),
        OPENCLAW_REMNIC_ACCESS_TOKEN: env.token === null ? "" : env.token || "test-token",
        OPENCLAW_ENGRAM_ACCESS_TOKEN: "",
        REMNIC_AUTH_TOKEN: "",
        ENGRAM_AUTH_TOKEN: "",
        REMNIC_HOOK_TOKEN: "",
        REMNIC_DAEMON_URL: "",
        ENGRAM_DAEMON_URL: "",
        AGY_PROJECT_DIR: "",
        AGY_TRANSCRIPT_DIR: "",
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
    child.stdin.end(isString(input) ? input : JSON.stringify(input));
  });
}

// Write an ATIF transcript under the XDG data dir the resolver checks.
function atifTranscript(home, sessionId, steps) {
  const dir = path.join(home, "data", "agy", "cli", "transcripts");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      schema_version: "ATIF-v1.7",
      session_id: sessionId,
      agent: { name: "agy" },
      steps,
      final_metrics: {},
    }),
  );
  return file;
}

function cursorPath(home, sessionId) {
  return path.join(home, "state", "remnic", "hooks", `remnic-cursor-${sessionId}`);
}

function donePath(home, sessionId) {
  return path.join(home, "state", "remnic", "hooks", `remnic-done-${sessionId}`);
}

function okServer(extra) {
  return (req, res) => {
    if (req.url === "/engram/v1/health") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "remembered preferences", count: 3, mode: "auto" }),
      );
    }
    if (req.url === "/engram/v1/observe") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/engram/v1/lcm/compaction/flush") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    }
    if (extra) return extra(req, res);
    res.writeHead(404).end();
  };
}

// ── session-start ──────────────────────────────────────────────────────────

test("post-tool-observe: missing payload transcriptPath falls back to the SQLite db", async () => {
  // The pane sends transcriptPath pointing at a .jsonl that never exists;
  // the old code parsed it as ATIF and threw. The db holds the turn.
  const home = mkHome();
  const sessionId = "fix-session-1";
  const { DatabaseSync } = require("node:sqlite");
  const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, `${sessionId}.db`));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER)");
  const blob = (...ss) => Buffer.concat([Buffer.from([8, 15]), ...ss.map((s) => Buffer.from(`\0${s}`))]);
  db.prepare("INSERT INTO steps VALUES (?,?,?,?,?)").run(0, 15, 3, blob("Payload-path fallback turn."), 0);
  db.close();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1", transcriptPath: path.join(home, "ghost.jsonl") },
      { port, home },
    );
    assertAgyNoop(json);
    const deadline = Date.now() + 10000;
    let observe = null;
    while (Date.now() < deadline) {
      observe = calls.find((c) => c.url === "/engram/v1/observe");
      if (observe) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(observe, "missing payload path fell back to the SQLite db");
    assert.match(observe.body.messages[0].content, /Payload-path fallback turn/);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: parses the agy native JSONL transcript by type", async () => {
  // The pane really sends transcriptPath at brain/<id>/.../transcript.jsonl.
  // Role comes from the type field, never text patterns.
  const home = mkHome();
  const sessionId = "jsonl-1";
  const dir = path.join(home, "brain", sessionId, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Track the nightly backup." }),
      JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", content: "Tracking it now." }),
      JSON.stringify({ type: "GENERIC", source: "MODEL", content: "heartbeat" }),
      "not json at all",
    ].join("\n"),
  );
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1", transcriptPath: path.join(dir, "transcript.jsonl") },
      { port, home },
    );
    assertAgyNoop(json);
    const deadline = Date.now() + 10000;
    let observe = null;
    while (Date.now() < deadline) {
      observe = calls.find((c) => c.url === "/engram/v1/observe");
      if (observe) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(observe, "jsonl transcript was observed");
    assert.equal(observe.body.messages.length, 2);
    assert.equal(observe.body.messages[0].role, "user");
    assert.match(observe.body.messages[0].content, /nightly backup/);
    assert.equal(observe.body.messages[1].role, "assistant");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: an over-cap JSONL transcript refuses the parse loudly", async () => {
  const home = mkHome();
  const sessionId = "jsonl-cap";
  const dir = path.join(home, "brain", sessionId, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let n = 0; n <= 10000; n++) {
    lines.push(JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: `line ${n}` }));
  }
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), lines.join("\n"));
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1", transcriptPath: path.join(dir, "transcript.jsonl") },
      { port, home },
    );
    assertAgyNoop(json);
    const logFile = path.join(home, ".remnic", "logs", "remnic-post-tool-observe.log");
    const deadline = Date.now() + 10000;
    let logged = "";
    while (Date.now() < deadline) {
      logged = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
      if (/parse failed/.test(logged)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.match(logged, /parse failed/, "worker logged the over-cap jsonl parse failure");
    assert.ok(!calls.find((c) => c.url === "/engram/v1/observe"), "no observe for over-cap jsonl");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: injects recall context and recovers cwd from AGY_PROJECT_DIR", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "session-start",
      { session_id: "s1", source: "startup" },
      { port, home, env: { extra: { AGY_PROJECT_DIR: home } } },
    );
    assert.match(assertAgyInject(json), /Remnic Memory Recall — 3 memories/);
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── user-prompt-recall ─────────────────────────────────────────────────────

test("user-prompt-recall: short prompts are skipped", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "user-prompt-recall",
      { session_id: "s1", prompt: "hi" },
      { port, home },
    );
    assertAgyNoop(json);
    assert.ok(!calls.find((c) => c.url === "/engram/v1/recall"), "recall not called");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── hooks.json matcher covers agy real file-edit tools ──
// wAN review: agy 1.5.10 surfaces write_to_file, replace_file_content and
// multi_replace_file_content — none of the bare write/edit names.
test("hooks.json PostToolUse matcher matches agy file-edit tools", async () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "hooks.json"), "utf8"));
  const group = hooks.remnic.PostToolUse;
  assert.ok(Array.isArray(group) && group.length === 1, "one PostToolUse group");
  const re = new RegExp(group[0].matcher);
  for (const tool of ["write_to_file", "replace_file_content", "multi_replace_file_content", "run_command"]) {
    assert.ok(re.test(tool), `matcher matches ${tool}`);
  }
  for (const tool of ["write", "edit", "apply_patch", "notebook_edit"]) {
    assert.ok(!re.test(tool), `matcher does not match legacy ${tool}`);
  }
});

// ── post-tool-observe with ATIF transcript ─────────────────────────────────

test("post-tool-observe: observes a turn stored in the agy SQLite conversation db", async () => {
  // 3449 shipped a hook that observed nothing: agy keeps transcripts only
  // in SQLite (<session_id>.db), never as JSON. A turn in SQLite must reach
  // /engram/v1/observe. Fixture: synthetic db, same schema, public-domain
  // turns only (no private paths).
  const home = mkHome();
  const sessionId = "fix-session-1";
  const { DatabaseSync } = require("node:sqlite");
  const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, `${sessionId}.db`));
  db.exec(
    "CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type TEXT, source TEXT)",
  );
  db.exec(
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER)",
  );
  const blob = (...ss) => Buffer.concat([Buffer.from([8, 15]), ...ss.map((s) => Buffer.from(`\0${s}`))]);
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?,?,?, ?,0)").run(
    0, 15, 3, blob("Remember that the staging database resets nightly."),
  );
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?,?,?, ?,0)").run(
    1, 132, 3, blob("write_file", '{"Path":"notes.txt"}', "Saved notes.txt with the staging reminder."),
  );
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?,?,?, ?,0)").run(
    2, 15, 3, blob("请记住每天备份数据库"),
  );
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?,?,?, ?,0)").run(
    3, 15, 3, blob("Explain (bot-foo) and call_1 with {\"Config\":true} please"),
  );
  db.close();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1" },
      { port, home },
    );
    assertAgyNoop(json);
    const deadline = Date.now() + 10000;
    let observe = null;
    while (Date.now() < deadline) {
      observe = calls.find((c) => c.url === "/engram/v1/observe");
      if (observe) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(observe, "observe endpoint was called for the SQLite turn");
    assert.equal(observe.body.sessionKey, sessionId);
    const contents = observe.body.messages.map((m) => m.content).join("\n---\n");
    assert.match(contents, /staging database resets nightly/);
    assert.match(contents, /请记住每天备份数据库/);
    assert.match(contents, /Explain \(bot-foo\)/);
    const byContent = Object.fromEntries(observe.body.messages.map((m) => [m.content.slice(0, 20), m.role]));
    assert.equal(byContent["Remember that the st"], "user");
    // Adversarial user text with tool-like patterns stays user: speaker
    // comes from row structure, never text patterns.
    const advRow = observe.body.messages.find((m) => /Explain \(bot-foo\)/.test(m.content));
    assert.equal(advRow.role, "user");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: an over-cap conversation db refuses the parse loudly", async () => {
  // Follow-up to the #3452 review: the steps read must carry a row-count
  // LIMIT. Past AGY_SQLITE_ROW_LIMIT the parse must fail through the
  // existing parse-failed path — logged and retried on each hook event —
  // rather than silently truncate the head, which would advance the cursor
  // over turns it never observed. Synthetic fixture: cap+1 minimal rows.
  const home = mkHome();
  const sessionId = "fix-session-cap";
  const { DatabaseSync } = require("node:sqlite");
  const dir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, `${sessionId}.db`));
  db.exec(
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER)",
  );
  const insert = db.prepare(
    "INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?,?,?,?,0)",
  );
  db.exec("BEGIN");
  for (let idx = 0; idx <= 10000; idx++) {
    insert.run(idx, 15, 3, Buffer.from("x"));
  }
  db.exec("COMMIT");
  db.close();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1" },
      { port, home },
    );
    assertAgyNoop(json);
    // The detached worker hits the cap, logs parse failed, and never posts.
    const logFile = path.join(home, ".remnic", "logs", "remnic-post-tool-observe.log");
    const deadline = Date.now() + 10000;
    let logged = "";
    while (Date.now() < deadline) {
      logged = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
      if (/parse failed/.test(logged)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.match(logged, /parse failed/, "worker logged the over-cap parse failure");
    assert.ok(
      !calls.find((c) => c.url === "/engram/v1/observe"),
      "no observe fired for the over-cap db",
    );
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: observes ATIF transcript delta resolved from session_id", async () => {
  const home = mkHome();
  const sessionId = "sess-atif-1";
  atifTranscript(home, sessionId, [
    { step_id: 1, timestamp: "t", source: "system", message: "You are Antigravity." },
    { step_id: 2, timestamp: "t", source: "user", message: "Please fix the flaky test in parser.ts" },
    {
      step_id: 3,
      timestamp: "t",
      source: "agent",
      message: "I'll update the test.",
      tool_calls: [
        { tool_call_id: "c1", function_name: "edit", arguments: { file_path: "parser.ts" } },
      ],
      observation: { results: [{ source_call_id: "c1", content: "edit applied" }] },
    },
  ]);
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1" },
      { port, home },
    );
    assertAgyNoop(json);
    // The observe runs in a detached worker — wait for it to hit the mock.
    const deadline = Date.now() + 10000;
    let observe = null;
    while (Date.now() < deadline) {
      observe = calls.find((c) => c.url === "/engram/v1/observe");
      if (observe) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(observe, "observe endpoint was called");
    assert.equal(observe.body.sessionKey, sessionId);
    const messages = observe.body.messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "user");
    assert.match(messages[0].content, /flaky test/);
    assert.equal(messages[1].role, "assistant");
    assert.match(messages[1].content, /tool call\] edit/);
    assert.match(messages[1].content, /tool result\] edit applied/);
    // Cursor advances only after the observe response succeeds; poll with a
    // deadline rather than a fixed sleep.
    const cursorDeadline = Date.now() + 10000;
    while (!fs.existsSync(cursorPath(home, sessionId)) && Date.now() < cursorDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(cursorPath(home, sessionId)), "cursor file written");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── no compaction hooks on agy ──────────────────────────────────────────────

test("post-compaction is not registered: agy has no compaction event", async () => {
  const home = mkHome();
  const sessionId = "sess-compact-1";
  atifTranscript(home, sessionId, [
    { step_id: 1, timestamp: "t", source: "user", message: "remember the deployment runbook location" },
    { step_id: 2, timestamp: "t", source: "agent", message: "Noted: runbook lives in docs/runbook.md." },
  ]);
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-compaction",
      { session_id: sessionId, summary: "compacted", prompt_id: "p1" },
      { port, home },
    );
    // Fail-open with no LCM flush: agy exposes no PreCompact/PostCompaction
    // event, so the shared pre-compact handler is never registered here.
    assertAgyNoop(json);
    let flush;
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      flush = calls.find((c) => c.url === "/engram/v1/lcm/compaction/flush");
      if (flush) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(flush, undefined, "no LCM compaction flush without a compaction event");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── session-end ────────────────────────────────────────────────────────────

test("session-end: final flush observes remaining tail and clears cursor", async () => {
  const home = mkHome();
  const sessionId = "sess-end-1";
  atifTranscript(home, sessionId, [
    { step_id: 1, timestamp: "t", source: "user", message: "final user message about the migration" },
  ]);
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "session-end",
      { session_id: sessionId, reason: "exit" },
      { port, home },
    );
    assertAgyNoop(json);
    const observe = calls.find((c) => c.url === "/engram/v1/observe");
    assert.ok(observe, "final flush observed the tail");
    assert.match(observe.body.messages[0].content, /migration/);
    assert.ok(!fs.existsSync(cursorPath(home, sessionId)), "cursor removed after successful flush");
    assert.ok(fs.existsSync(donePath(home, sessionId)), "done tombstone written");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-end: a queued observe worker does not replay the transcript", async () => {
  const home = mkHome();
  const sessionId = "sess-end-queued";
  atifTranscript(home, sessionId, [
    { step_id: 1, timestamp: "t", source: "user", message: "the last message of the session" },
  ]);
  const { server, port, calls } = await startServer(okServer());
  try {
    await runHook("session-end", { session_id: sessionId, reason: "exit" }, { port, home });
    const observesBefore = calls.filter((c) => c.url === "/engram/v1/observe").length;
    assert.equal(observesBefore, 1, "session-end flushed the tail once");
    // A detached observe worker spawned just before SessionEnd can still be
    // queued behind the lock; once it runs it must see the done tombstone
    // and exit instead of treating the removed cursor as 0.
    await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1" },
      { port, home },
    );
    // Give the detached worker time to acquire the lock and (wrongly) observe.
    await new Promise((r) => setTimeout(r, 3000));
    const observesAfter = calls.filter((c) => c.url === "/engram/v1/observe").length;
    assert.equal(observesAfter, observesBefore, "queued worker did not replay the transcript");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session resume: done marker restores the cursor checkpoint and observation resumes", async () => {
  const home = mkHome();
  const sessionId = "sess-resume-1";
  atifTranscript(home, sessionId, [
    { step_id: 1, timestamp: "t", source: "user", message: "first message before the break" },
  ]);
  const { server, port, calls } = await startServer(okServer());
  try {
    await runHook("session-end", { session_id: sessionId, reason: "exit" }, { port, home });
    assert.ok(fs.existsSync(donePath(home, sessionId)), "done marker written");
    assert.ok(!fs.existsSync(cursorPath(home, sessionId)), "cursor removed after flush");

    // Antigravity reuses session_id across resume; the transcript gains a step.
    atifTranscript(home, sessionId, [
      { step_id: 1, timestamp: "t", source: "user", message: "first message before the break" },
      { step_id: 2, timestamp: "t", source: "user", message: "new message after resume" },
    ]);
    await runHook("session-start", { session_id: sessionId, source: "resume" }, { port, home });
    assert.ok(!fs.existsSync(donePath(home, sessionId)), "done marker cleared on resume");
    assert.ok(fs.existsSync(cursorPath(home, sessionId)), "cursor restored from checkpoint");

    await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p2" },
      { port, home },
    );
    const deadline = Date.now() + 10000;
    let observes = [];
    while (Date.now() < deadline) {
      observes = calls.filter((c) => c.url === "/engram/v1/observe");
      if (observes.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(observes.length >= 2, "post-resume observe ran");
    const last = observes[observes.length - 1];
    assert.equal(last.body.messages.length, 1, "only the new tail was observed");
    assert.match(last.body.messages[0].content, /after resume/);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── camelCase payload fallbacks (agy native contract) ──────────────────────

test("session-start: accepts conversationId when session_id is absent", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "session-start",
      { conversationId: "camel-1", source: "startup" },
      { port, home },
    );
    assert.match(assertAgyInject(json), /Remnic Memory Recall/);
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called");
    assert.equal(recall.body.sessionKey, "camel-1");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: snake_case session_id wins over conversationId", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    await runHook(
      "session-start",
      { session_id: "snake-1", conversationId: "camel-1", source: "startup" },
      { port, home },
    );
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called");
    assert.equal(recall.body.sessionKey, "snake-1");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("session-start: DEVIN_PROJECT_DIR does not override AGY_PROJECT_DIR", async () => {
  // Cross-host isolation: the active host's variable wins even when another
  // host's variable is set to a different directory.
  const home = mkHome();
  const other = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "session-start",
      { session_id: "s1", source: "startup" },
      { port, home, env: { extra: { AGY_PROJECT_DIR: home, DEVIN_PROJECT_DIR: other } } },
    );
    assertAgyInject(json);
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called");
    assert.ok(recall.body.query.includes(`project: ${path.basename(home)}`));
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("user-prompt-recall: accepts lastUserInput when prompt is absent", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "user-prompt-recall",
      { session_id: "s1", lastUserInput: "please remember the deployment runbook location" },
      { port, home },
    );
    assert.match(assertAgyInject(json), /remnic-memory/);
    const recall = calls.find((c) => c.url === "/engram/v1/recall");
    assert.ok(recall, "recall was called");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("user-prompt-recall: PreInvocation invocationNum=0 injects recall and invocationNum>0 returns {} without re-recalling", async () => {
  const home = mkHome();
  const { server, port, calls } = await startServer(okServer());
  try {
    const first = await runHook(
      "user-prompt-recall",
      {
        conversationId: "s-inv-1",
        invocationNum: 0,
        lastUserInput: "please remember the deployment runbook location",
      },
      { port, home },
    );
    assert.match(assertAgyInject(first.json), /remnic-memory/);
    assert.equal(calls.filter((c) => c.url === "/engram/v1/recall").length, 1);

    const followup = await runHook(
      "user-prompt-recall",
      {
        conversationId: "s-inv-1",
        invocationNum: 1,
        lastUserInput: "please remember the deployment runbook location",
      },
      { port, home },
    );
    assertAgyNoop(followup.json);
    assert.equal(
      calls.filter((c) => c.url === "/engram/v1/recall").length,
      1,
      "follow-up PreInvocation must not re-query recall",
    );
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("emitContext: lone UTF-16 surrogates in recall context are normalized to well-formed UTF-8 for agy protojson", async () => {
  const home = mkHome();
  const { server, port } = await startServer((req, res) => {
    if (req.url === "/engram/v1/live" || req.url === "/engram/v1/health") return res.writeHead(200).end("ok");
    if (req.url === "/engram/v1/recall") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ context: "hello \ud83d world", count: 1, mode: "minimal" }),
      );
    }
    res.writeHead(404).end();
  });
  try {
    const startRes = await runHook(
      "session-start",
      { conversationId: "s-surrogate-1", source: "startup" },
      { port, home },
    );
    assert.doesNotMatch(startRes.stdout, /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/, "no unpaired surrogate escape on stdout");
    const startText = assertAgyInject(startRes.json);
    assert.equal(startText.isWellFormed(), true);
    assert.ok(startText.includes("hello \ufffd world"), "lone surrogate replaced with U+FFFD");

    const promptRes = await runHook(
      "user-prompt-recall",
      {
        conversationId: "s-surrogate-1",
        invocationNum: 0,
        lastUserInput: "please remember the surrogate truncation case",
      },
      { port, home },
    );
    assert.doesNotMatch(promptRes.stdout, /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/, "no unpaired surrogate escape on stdout");
    const promptText = assertAgyInject(promptRes.json);
    assert.equal(promptText.isWellFormed(), true);
    assert.ok(promptText.includes("hello \ufffd world"), "lone surrogate replaced with U+FFFD");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── fail-open ──────────────────────────────────────────────────────────────

test("fail-open: dead daemon still emits valid agy protojson and never throws", async () => {
  const home = mkHome();
  // Nothing listening on this port.
  const { json } = await runHook(
    "session-start",
    { session_id: "dead-1", source: "startup" },
    { port: 1, home },
  );
  assert.match(assertAgyInject(json), /daemon not running|server unreachable/);
  fs.rmSync(home, { recursive: true, force: true });
});

// ── bounded jsonl read (CodeRabbit #3454 short-read finding) ────────────────

test("readBounded accumulates multiple short reads before EOF", () => {
  const { readBounded } = require("./remnic-agy-jsonl-read.cjs");
  const content = Buffer.from('{"a":1}\n{"b":2}\n{"c":3}\n', "utf8");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-agy-rb-")), "t.jsonl");
  fs.writeFileSync(file, content);
  const realRead = fs.readSync;
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  let calls = 0;
  try {
    fs.readSync = (fd, buf, off, len, pos) => {
      calls += 1;
      // Positive short reads: at most 5 bytes per call, then EOF.
      return realRead(fd, buf, off, Math.min(len, 5), pos);
    };
    const got = readBounded(file, 1024);
    assert.deepEqual(got, content, "short reads accumulate to the full file");
    assert.ok(calls > 1, `expected multiple short reads, saw ${calls}`);
  } finally {
    fs.readSync = realRead;
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    void realOpen;
    void realClose;
  }
});

test("readBounded returns maxBytes + 1 so the caller can reject the cap", () => {
  const { readBounded } = require("./remnic-agy-jsonl-read.cjs");
  const content = Buffer.alloc(300, "x");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "remnic-agy-rb-")), "t.jsonl");
  fs.writeFileSync(file, content);
  const realRead = fs.readSync;
  try {
    fs.readSync = (fd, buf, off, len, pos) => realRead(fd, buf, off, Math.min(len, 7), pos);
    const got = readBounded(file, 100);
    assert.equal(got.length, 101, "bound + 1 is returned even under short reads");
  } finally {
    fs.readSync = realRead;
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

// A non-internal IPv4 from the host's own interfaces: classified non-loopback
// by the hook's gate, yet still reachable by a server bound to the same
// address — keeps both gate tests hermetic. Tests skip when the host has none.
function nonLoopbackIPv4() {
  const os = require("node:os");
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return null;
}

const lanIPv4 = nonLoopbackIPv4();

test("hook refuses to send to a non-loopback plain-http daemon without the cleartext opt-in", { skip: !lanIPv4 && "no non-loopback interface" }, async () => {
  const host = lanIPv4;
  const home = mkHome();
  // Bind to the same non-loopback address the hook will target, so "no
  // request arrived" is a real observation, not a vacuous connection failure.
  const server = http.createServer((req, res) => okServer()(req, res));
  const listening = Promise.withResolvers();
  server.listen(0, host, () => listening.resolve());
  await listening.promise;
  const port = server.address().port;
  const calls = [];
  server.on("request", (req) => calls.push({ url: req.url }));
  try {
    const { json, stderr } = await runHook(
      "session-start",
      { session_id: "cleartext-1", source: "startup" },
      { port, home, env: { extra: { REMNIC_DAEMON_URL: `http://${host}:${port}`, REMNIC_MCP_ALLOW_CLEARTEXT_HTTP: "", AGY_PROJECT_DIR: home } } },
    );
    assert.match(assertAgyInject(json), /daemon disabled/, "hook must emit valid agy protojson without breaking the host session");
    assert.match(stderr, /REMNIC_MCP_ALLOW_CLEARTEXT_HTTP/, "refusal names the opt-in");
    assert.ok(!stderr.slice(stderr.indexOf("plain http://")).includes(host), "refusal must not echo the configured host");
    assert.equal(calls.length, 0, "no request may reach the remote http daemon");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("hook proceeds with a warning when the cleartext opt-in is set", { skip: !lanIPv4 && "no non-loopback interface" }, async () => {
  const host = lanIPv4;
  const home = mkHome();
  const server = http.createServer((req, res) => okServer()(req, res));
  const listening = Promise.withResolvers();
  server.listen(0, host, () => listening.resolve());
  await listening.promise;
  const port = server.address().port;
  const calls = [];
  server.on("request", (req) => calls.push({ url: req.url }));
  try {
    const { stderr } = await runHook(
      "session-start",
      { session_id: "cleartext-2", source: "startup" },
      { port, home, env: { extra: { REMNIC_DAEMON_URL: `http://${host}:${port}`, REMNIC_MCP_ALLOW_CLEARTEXT_HTTP: "1", AGY_PROJECT_DIR: home } } },
    );
    assert.match(stderr, /cleartext/i, "opt-in still warns");
    assert.ok(calls.find((c) => c.url === "/engram/v1/recall"), "opt-in lets the hook send");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("post-tool-observe: batches a large transcript delta under the daemon body cap (#10689)", async () => {
  // A ~5000-message transcript wedge: one >128 KiB body earned a 413, the
  // cursor never advanced, and the next post was strictly larger. The
  // worker now splits the delta into bounded batches and advances per batch.
  const home = mkHome();
  const sessionId = "batch-session-1";
  // 24 messages × ~6 KiB each ≈ 150 KiB — must split into ≥2 posts under
  // the runner's 96 KiB batch budget.
  const steps = [];
  for (let n = 0; n < 24; n++) {
    steps.push({ step_id: n + 1, timestamp: "t", source: n % 2 ? "agent" : "user", message: `msg ${n} ` + "x".repeat(6000) });
  }
  const transcript = atifTranscript(home, sessionId, steps);
  const { server, port, calls } = await startServer(okServer());
  try {
    const { json } = await runHook(
      "post-tool-observe",
      { session_id: sessionId, tool_name: "edit", prompt_id: "p1", transcriptPath: transcript },
      { port, home },
    );
    assertAgyNoop(json);
    const cursor = () =>
      fs.existsSync(cursorPath(home, sessionId)) ? Number(fs.readFileSync(cursorPath(home, sessionId), "utf8")) : 0;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && cursor() < 24) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const observes = calls.filter((c) => c.url === "/engram/v1/observe");
    assert.ok(observes.length >= 2, `expected >=2 observe batches, got ${observes.length}`);
    const posted = observes.reduce((n, c) => n + c.body.messages.length, 0);
    assert.equal(posted, 24, "all new messages posted across batches");
    for (const c of observes) {
      assert.ok(
        Buffer.byteLength(JSON.stringify(c.body)) < 128 * 1024,
        "each batch under the daemon 128 KiB body cap",
      );
    }
    assert.equal(cursor(), 24, "cursor advanced to the full count");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

