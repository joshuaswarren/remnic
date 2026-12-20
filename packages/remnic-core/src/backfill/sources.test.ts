import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import {
  discoverBackfillSessions,
  parseClaudeSessionFile,
  parseCodexSessionFile,
  parseHermesTranscriptFile,
  parseOpenClawSessionFile,
  readHermesStateDb,
} from "./sources.js";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-backfill-sources-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const CLAUDE_SAMPLE = [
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
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "You use Neovim." },
        { type: "tool_use", id: "t1", name: "Read", input: {} },
      ],
    },
  }),
  JSON.stringify({
    type: "user",
    sessionId: "s-1",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }],
    },
  }),
  JSON.stringify({ type: "summary", summary: "compacted" }),
].join("\n");

test("parseClaudeSessionFile keeps only user/assistant text turns", () => {
  const parsed = parseClaudeSessionFile(CLAUDE_SAMPLE, "/tmp/s-1.jsonl");
  assert.equal(parsed.sessionId, "s-1");
  assert.equal(parsed.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(parsed.turns.length, 2);
  assert.deepEqual(parsed.turns[0], {
    role: "user",
    text: "Which editor do I use?",
    timestamp: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(parsed.turns[1], {
    role: "assistant",
    text: "You use Neovim.",
    timestamp: "2026-01-01T00:00:01.000Z",
  });
  assert.equal(parsed.malformedLines, 0);
});

test("parseClaudeSessionFile skips sidechain and meta entries", () => {
  const text = [
    JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "subagent" } }),
    JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "real" } }),
  ].join("\n");
  const parsed = parseClaudeSessionFile(text, "/tmp/side.jsonl");
  assert.deepEqual(
    parsed.turns.map((turn) => turn.text),
    ["real"],
  );
});

test("parseClaudeSessionFile counts malformed lines and keeps going", () => {
  const text = ["{not json", JSON.stringify({ type: "user", message: { role: "user", content: "ok" } })].join(
    "\n",
  );
  const parsed = parseClaudeSessionFile(text, "/tmp/s.jsonl");
  assert.equal(parsed.malformedLines, 1);
  assert.equal(parsed.turns.length, 1);
});

const CODEX_SAMPLE = [
  JSON.stringify({
    timestamp: "2026-02-01T00:00:00.000Z",
    type: "session_meta",
    payload: { id: "codex-sess-1", timestamp: "2026-02-01T00:00:00.000Z", cwd: "/tmp" },
  }),
  JSON.stringify({
    timestamp: "2026-02-01T00:00:05.000Z",
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "What database did we pick?" }],
    },
  }),
  JSON.stringify({
    timestamp: "2026-02-01T00:00:06.000Z",
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "PostgreSQL." }],
    },
  }),
  JSON.stringify({
    timestamp: "2026-02-01T00:00:07.000Z",
    type: "response_item",
    payload: { type: "function_call", name: "shell", arguments: "{}" },
  }),
].join("\n");

test("parseCodexSessionFile reads session_meta and response_item messages", () => {
  const parsed = parseCodexSessionFile(
    CODEX_SAMPLE,
    "/tmp/rollout-2026-02-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl",
  );
  assert.equal(parsed.sessionId, "codex-sess-1");
  assert.equal(parsed.startedAt, "2026-02-01T00:00:00.000Z");
  assert.deepEqual(
    parsed.turns.map((turn) => [turn.role, turn.text]),
    [
      ["user", "What database did we pick?"],
      ["assistant", "PostgreSQL."],
    ],
  );
});

test("parseCodexSessionFile derives the session id from the rollout filename", () => {
  const parsed = parseCodexSessionFile(
    CODEX_SAMPLE,
    "/tmp/rollout-2026-02-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl",
  );
  const withoutMeta = parseCodexSessionFile(
    JSON.stringify({
      timestamp: "2026-02-01T00:00:01.000Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    }),
    "/tmp/rollout-2026-02-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl",
  );
  assert.equal(parsed.sessionId, "codex-sess-1");
  assert.equal(withoutMeta.sessionId, "11111111-2222-3333-4444-555555555555");
});

const OPENCLAW_SAMPLE = [
  JSON.stringify({ type: "session", id: "session-abc123", cwd: "/srv/app", timestamp: 1760000000000 }),
  JSON.stringify({
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text: "Привет" }],
      timestamp: 1760000001000,
    },
  }),
  JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Привет! Чем помочь?" }],
      timestamp: 1760000002000,
    },
  }),
  JSON.stringify({ type: "compaction", summary: "earlier turns" }),
].join("\n");

test("parseOpenClawSessionFile reads text blocks and millisecond timestamps", () => {
  const parsed = parseOpenClawSessionFile(OPENCLAW_SAMPLE, "/tmp/session-abc123.jsonl");
  assert.equal(parsed.sessionId, "session-abc123");
  assert.equal(parsed.startedAt, new Date(1760000000000).toISOString());
  assert.deepEqual(
    parsed.turns.map((turn) => [turn.role, turn.text]),
    [
      ["user", "Привет"],
      ["assistant", "Привет! Чем помочь?"],
    ],
  );
  assert.equal(parsed.turns[0].timestamp, new Date(1760000001000).toISOString());
});

test("parseHermesTranscriptFile reads message-dict JSONL and skips tool rows", () => {
  const text = [
    JSON.stringify({ role: "user", content: "What is my favorite language?", timestamp: "2026-03-01T00:00:00.000Z" }),
    JSON.stringify({ role: "tool", content: "tool output" }),
    JSON.stringify({ role: "assistant", content: "Rust." }),
  ].join("\n");
  const parsed = parseHermesTranscriptFile(text, "/tmp/h-1.jsonl");
  assert.equal(parsed.sessionId, "h-1");
  assert.deepEqual(
    parsed.turns.map((turn) => [turn.role, turn.text]),
    [
      ["user", "What is my favorite language?"],
      ["assistant", "Rust."],
    ],
  );
});

function createHermesStateDb(dbPath: string): void {
  const db = openBetterSqlite3(dbPath);
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        started_at REAL NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        timestamp REAL NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
    `);
    const insertSession = db.prepare("INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)");
    insertSession.run("chat-1", "cli", 1760000000);
    insertSession.run("cron-1", "cron", 1760000100);
    const insertMessage = db.prepare(
      "INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, ?, ?, ?, ?)",
    );
    insertMessage.run("chat-1", "user", "Which editor do I use?", 1760000001, 1);
    insertMessage.run("chat-1", "assistant", "Neovim.", 1760000002, 1);
    insertMessage.run("chat-1", "user", "stale compacted row", 1760000003, 0);
    insertMessage.run("cron-1", "user", "cron prompt", 1760000101, 1);
    insertMessage.run("cron-1", "assistant", "cron reply", 1760000102, 1);
  } finally {
    db.close();
  }
}

test("readHermesStateDb reads sessions and messages and skips cron by default", async () => {
  await withDir(async (dir) => {
    const dbPath = path.join(dir, "state.db");
    createHermesStateDb(dbPath);
    const sessions = readHermesStateDb(dbPath);
    assert.equal(sessions.length, 1);
    const [session] = sessions;
    assert.equal(session.source, "hermes");
    assert.equal(session.sessionId, "chat-1");
    assert.equal(session.sourceKind, "cli");
    assert.equal(session.path, `${dbPath}#chat-1`);
    assert.equal(session.startedAt, new Date(1760000000 * 1000).toISOString());
    assert.deepEqual(
      session.turns.map((turn) => [turn.role, turn.text]),
      [
        ["user", "Which editor do I use?"],
        ["assistant", "Neovim."],
      ],
    );
    const included = readHermesStateDb(dbPath, { includeSystemSources: true });
    assert.equal(included.length, 2);
  });
});

test("readHermesStateDb returns [] for a missing file or foreign schema", async () => {
  await withDir(async (dir) => {
    assert.deepEqual(readHermesStateDb(path.join(dir, "missing.db")), []);
    const otherDb = path.join(dir, "other.db");
    const db = openBetterSqlite3(otherDb);
    db.exec("CREATE TABLE unrelated (x TEXT)");
    db.close();
    assert.deepEqual(readHermesStateDb(otherDb), []);
  });
});

test("discoverBackfillSessions walks each host's default locations", async () => {
  await withDir(async (homeDir) => {
    const claudeDir = path.join(homeDir, ".claude", "projects", "proj-1");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(path.join(claudeDir, "s-claude.jsonl"), CLAUDE_SAMPLE, "utf8");

    const codexDir = path.join(homeDir, ".codex", "sessions", "2026", "01", "01");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      path.join(codexDir, "rollout-2026-01-01T00-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl"),
      CODEX_SAMPLE,
      "utf8",
    );

    const openclawDir = path.join(homeDir, ".openclaw", "agents", "main", "sessions");
    await mkdir(openclawDir, { recursive: true });
    await writeFile(path.join(openclawDir, "session-abc123.jsonl"), OPENCLAW_SAMPLE, "utf8");

    const hermesDir = path.join(homeDir, ".hermes");
    await mkdir(path.join(hermesDir, "sessions"), { recursive: true });
    await writeFile(
      path.join(hermesDir, "sessions", "h-1.jsonl"),
      JSON.stringify({ role: "user", content: "hi" }),
      "utf8",
    );
    createHermesStateDb(path.join(hermesDir, "state.db"));

    const all = await discoverBackfillSessions({
      homeDir,
      sources: ["hermes", "openclaw", "claude", "codex"],
    });
    const bySource = new Map(all.sessions.map((session) => [`${session.source}:${session.sessionId}`, session]));
    assert.equal(all.sessions.length, 5);
    assert.ok(bySource.has("claude:s-1"));
    assert.ok(bySource.has("codex:codex-sess-1"));
    assert.ok(bySource.has("openclaw:session-abc123"));
    assert.ok(bySource.has("hermes:h-1"));
    assert.ok(bySource.has("hermes:chat-1"));
    assert.deepEqual(all.malformedSessionFiles, []);

    const onlyClaude = await discoverBackfillSessions({ homeDir, sources: ["claude"] });
    assert.deepEqual(
      onlyClaude.sessions.map((session) => session.source),
      ["claude"],
    );
  });
});

test("parseOpenClawSessionFile counts an out-of-range timestamp as malformed, not a crash", () => {
  const text = [
    JSON.stringify({ type: "session", id: "s-bad-ts", timestamp: 1e100 }),
    JSON.stringify({ type: "message", message: { role: "user", content: "hi", timestamp: 1e100 } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: "hello" } }),
  ].join("\n");
  const parsed = parseOpenClawSessionFile(text, "/tmp/s-bad-ts.jsonl");
  assert.equal(parsed.malformedLines, 2);
  assert.deepEqual(
    parsed.turns.map((turn) => turn.text),
    ["hello"],
  );
});

test("readHermesStateDb skips a message whose timestamp is out of range", async () => {
  await withDir(async (dir) => {
    const dbPath = path.join(dir, "state.db");
    const db = openBetterSqlite3(dbPath);
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at REAL NOT NULL);
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT,
          timestamp REAL NOT NULL,
          active INTEGER NOT NULL DEFAULT 1
        );
      `);
      db.prepare("INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)").run(
        "chat-1",
        "cli",
        1760000000,
      );
      const insertMessage = db.prepare(
        "INSERT INTO messages (session_id, role, content, timestamp, active) VALUES (?, ?, ?, ?, ?)",
      );
      insertMessage.run("chat-1", "user", "valid question", 1760000001, 1);
      insertMessage.run("chat-1", "assistant", "out-of-range row", 1e100, 1);
    } finally {
      db.close();
    }
    const sessions = readHermesStateDb(dbPath);
    assert.equal(sessions.length, 1);
    assert.deepEqual(
      sessions[0].turns.map((turn) => turn.text),
      ["valid question"],
    );
  });
});

test("discoverBackfillSessions scans an explicit --dir override", async () => {
  await withDir(async (dir) => {
    const sub = path.join(dir, "nested");
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(sub, "s-1.jsonl"), CLAUDE_SAMPLE, "utf8");
    const result = await discoverBackfillSessions({
      homeDir: dir,
      sources: ["claude"],
      dir,
    });
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].sessionId, "s-1");
    assert.equal(result.sessions[0].source, "claude");
  });
});

test("discoverBackfillSessions --dir detects Claude by markers even with sidechain lines", async () => {
  await withDir(async (dir) => {
    await writeFile(
      path.join(dir, "mixed.jsonl"),
      [
        JSON.stringify({
          type: "user",
          isSidechain: true,
          message: { role: "user", content: "subagent chatter" },
        }),
        JSON.stringify({ type: "user", sessionId: "s-c", message: { role: "user", content: "real" } }),
      ].join("\n"),
      "utf8",
    );
    const result = await discoverBackfillSessions({
      homeDir: dir,
      sources: ["claude", "openclaw"],
      dir,
    });
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].source, "claude");
    assert.deepEqual(
      result.sessions[0].turns.map((turn) => turn.text),
      ["real"],
    );
  });
});

test("discoverBackfillSessions --dir keeps discovery within the requested sources", async () => {
  await withDir(async (dir) => {
    await writeFile(path.join(dir, "claude.jsonl"), CLAUDE_SAMPLE, "utf8");
    await writeFile(path.join(dir, "openclaw.jsonl"), OPENCLAW_SAMPLE, "utf8");
    const result = await discoverBackfillSessions({
      homeDir: dir,
      sources: ["openclaw"],
      dir,
    });
    assert.deepEqual(
      result.sessions.map((session) => session.source),
      ["openclaw"],
    );
  });
});
