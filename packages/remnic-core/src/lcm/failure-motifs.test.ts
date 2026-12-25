import assert from "node:assert/strict";
import test from "node:test";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { LcmArchive } from "./archive.js";
import { collectFailureMotifs, failureSignature, formatFailureMotifs } from "./failure-motifs.js";
import { applyLcmSchema } from "./schema.js";

interface RecordedCall {
  session: string;
  turn?: number;
  tool?: string;
  result: string;
  isError?: boolean;
}

function openArchive() {
  const db = openBetterSqlite3(":memory:");
  applyLcmSchema(db);
  return { db, archive: new LcmArchive(db) };
}

function recordCall(archive: LcmArchive, { session, turn = 0, tool = "Bash", result, isError }: RecordedCall): void {
  const id = `call-${turn}`;
  archive.appendMessages(session, [
    {
      turnIndex: turn,
      role: "assistant",
      content: "call",
      sourceFormat: "anthropic",
      rawContent: [{ type: "tool_use", id, name: tool, input: {} }],
    },
    {
      turnIndex: turn + 1,
      role: "user",
      content: "result",
      sourceFormat: "anthropic",
      rawContent: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }],
    },
  ]);
}

function recordCodexCall(archive: LcmArchive, session: string, output: string): void {
  archive.appendMessages(session, [
    {
      turnIndex: 0,
      role: "assistant",
      content: "call",
      sourceFormat: "openai",
      rawContent: [
        { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output },
      ],
    },
  ]);
}

test("signatures keep what went wrong and mask what it happened to", () => {
  const cases: Array<[string, string | null]> = [
    ["bash: frobnicate: command not found", "bash <*> command not found"],
    ["ENOENT: no such file or directory, open '/home/example/plan.json'", "ENOENT no such file or directory open <*>"],
    [
      "TypeError: Cannot read properties of undefined (reading 'customerName')",
      "TypeError cannot read properties of undefined reading <*>",
    ],
    [
      "src/app.ts(12,5): error TS2345: Argument of type 'Invoice' is not assignable to parameter of type 'Receipt'.",
      "<*> error TS2345 argument of type <*> is not assignable to parameter of type <*>",
    ],
    ["<tool_use_error>String to replace not found in file.</tool_use_error>", "string to replace not found in file"],
    [
      "requests.exceptions.ConnectionError: request failed with status 503",
      "ConnectionError request failed with status 503",
    ],
    // A class name can carry a company or project name.
    ["AcmeBillingError: permission denied", "<*> permission denied"],
    // Only common words are left, which would group unrelated failures.
    ["Error in module checkout", null],
  ];
  for (const [line, expected] of cases) assert.equal(failureSignature(line), expected, line);
});

test("a failure repeated across sessions becomes one motif, with the tool named on the call", async () => {
  const { db, archive } = openArchive();
  const missing = (command: string) => `Exit code 127\nbash: ${command}: command not found`;
  recordCall(archive, { session: "one", result: missing("frobnicate"), isError: true });
  recordCall(archive, { session: "one", turn: 2, result: missing("defrobnicate"), isError: true });
  recordCall(archive, { session: "two", result: missing("frobnicate"), isError: true });
  const setDay = db.prepare("UPDATE lcm_messages SET created_at = ? WHERE session_id = ?");
  setDay.run("2026-03-01T09:00:00.000Z", "one");
  setDay.run("2026-03-04T09:00:00.000Z", "two");

  const motifs = await collectFailureMotifs(db);

  assert.equal(motifs.length, 1);
  assert.match(motifs[0].motif_id, /^[0-9a-f]{16}$/);
  assert.deepEqual(motifs[0], {
    schema: "remnic.failure-motif.v1",
    motif_id: motifs[0].motif_id,
    tool: "bash",
    signature: "bash <*> command not found",
    occurrences: 3,
    sessions: 2,
    first_seen: "2026-03-01",
    last_seen: "2026-03-04",
    message_ids: [2, 4, 6],
  });
});

test("no secret, path, address or name reaches the export", async () => {
  const { db, archive } = openArchive();
  const planted = [
    "/home/example/initech/plan.json",
    "~/initech/plan.json",
    "C:\\Users\\example\\initech.txt",
    "203.0.113.7",
    "2001:db8::17",
    "build-box.initech.example",
    "pat@initech.example",
    "https://wiki.initech.example/runbook?key=hunter2",
    `ghp_${"a1B2c3".repeat(6)}`,
    `AKIA${"Q7R8".repeat(4)}`,
    "password=hunter2",
    "Initech",
  ];
  for (const [index, value] of planted.entries()) {
    const call = { turn: index * 2, tool: "mcp__initech__deploy", isError: true };
    recordCall(archive, { ...call, session: "initech-1", result: `Error: permission denied for ${value}` });
    recordCall(archive, { ...call, session: "initech-2", result: `Error: permission denied for ${value}` });
  }

  const exported = formatFailureMotifs(await collectFailureMotifs(db));

  assert.equal(exported.trimEnd().split("\n").length, 1);
  const motif = JSON.parse(exported);
  assert.equal(motif.signature, "error permission denied for <*>");
  assert.equal(motif.tool, "mcp");
  assert.equal(motif.occurrences, planted.length * 2);
  assert.doesNotMatch(exported, /initech|example|hunter2|203\.0|db8|ghp_|AKIA/i);
});

test("error text in a result that is not marked as failed does not count", async () => {
  const { db, archive } = openArchive();
  const text = "TypeError: Cannot read properties of undefined";
  recordCall(archive, { session: "flag-false", result: text, isError: false });
  recordCall(archive, { session: "no-flag", result: text });
  recordCodexCall(archive, "exit-zero", `Process exited with code 0\nOutput:\n${text}`);

  assert.deepEqual(await collectFailureMotifs(db, { minOccurrences: 1, minSessions: 1 }), []);
});

test("Codex results count by exit code, from the header or the JSON wrapper", async () => {
  const { db, archive } = openArchive();
  const text = "fatal: not a git repository";
  recordCodexCall(archive, "header", `Wall time: 0.1 seconds\nProcess exited with code 128\nOutput:\n${text}`);
  recordCodexCall(archive, "wrapper", JSON.stringify({ output: text, metadata: { exit_code: 128 } }));
  recordCodexCall(archive, "killed", `Process exited with code -1\nOutput:\n${text}`);

  const [motif, ...others] = await collectFailureMotifs(db);

  assert.deepEqual(others, []);
  assert.equal(motif.tool, "exec_command");
  assert.equal(motif.signature, "fatal not a git repository");
  assert.equal(motif.sessions, 3);
});

test("failures on different pages of the archive are counted together", async () => {
  const { db, archive } = openArchive();
  const failure = { result: "Error: permission denied", isError: true };
  recordCall(archive, { ...failure, session: "one" });
  archive.appendMessages(
    "filler",
    Array.from({ length: 1100 }, (_, turnIndex) => ({
      turnIndex,
      role: "user",
      content: "x",
      parts: [{ kind: "text" as const, payload: { text: "x" } }],
    }))
  );
  recordCall(archive, { ...failure, session: "two" });

  const [motif] = await collectFailureMotifs(db, { minOccurrences: 2 });

  assert.equal(motif.occurrences, 2);
  assert.equal(motif.sessions, 2);
});

test("extraTerms exports the caller's own tool and command names", async () => {
  const { db, archive } = openArchive();
  recordCall(archive, {
    session: "one",
    tool: "AcmeTest",
    result: "Error: permission denied for Frobnicate",
    isError: true,
  });

  const [motif] = await collectFailureMotifs(db, {
    minOccurrences: 1,
    minSessions: 1,
    extraTerms: ["AcmeTest", "frobnicate"],
  });

  assert.equal(motif.tool, "acmetest");
  assert.equal(motif.signature, "error permission denied for frobnicate");
});

test("a one-off failure is left out, and invalid options are refused", async () => {
  const { db, archive } = openArchive();
  recordCall(archive, { session: "one", result: "Error: permission denied", isError: true });

  assert.equal(formatFailureMotifs(await collectFailureMotifs(db)), "");
  await assert.rejects(collectFailureMotifs(db, { minOccurrences: 2.5 }), RangeError);
  await assert.rejects(collectFailureMotifs(db, { minSessions: 0 }), RangeError);
  await assert.rejects(collectFailureMotifs(db, { extraTerms: ["two words"] }), RangeError);
});
