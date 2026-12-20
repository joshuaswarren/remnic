import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  findAnsweredQuestions,
  planQuestionLifecycle,
  rankOpenQuestions,
  sweepQuestions,
  type LifecycleQuestion,
} from "./questions-lifecycle.js";
import { parseQuestionLifecycleConfig } from "./questions-lifecycle-config.js";
import { persistExtractedQuestions } from "./orchestration/questions-persist.js";
import { readMaybeEncryptedFile } from "./secure-store/secure-fs.js";
import { StorageManager } from "./storage.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function question(id: string, text: string, over: Partial<LifecycleQuestion> = {}): LifecycleQuestion {
  return {
    id,
    question: text,
    context: "",
    priority: 0.5,
    resolved: false,
    created: new Date(NOW - DAY).toISOString(),
    filePath: `/tmp/${id}.md`,
    ...over,
  };
}

test("config: defaults, zero values, string forms, and rejects bad values", () => {
  assert.deepEqual(parseQuestionLifecycleConfig({}), {
    enabled: true,
    maxOpen: 50,
    maxAgeDays: 30,
    surfaceLimit: 5,
  });
  const zero = parseQuestionLifecycleConfig({ enabled: "true", maxOpen: 0, maxAgeDays: "0", surfaceLimit: 0 });
  assert.deepEqual(zero, { enabled: true, maxOpen: 0, maxAgeDays: 0, surfaceLimit: 0 });
  assert.equal(parseQuestionLifecycleConfig({ enabled: "false" }).enabled, false);
  assert.throws(() => parseQuestionLifecycleConfig({ maxOpen: -1 }), /maxOpen/);
  assert.throws(() => parseQuestionLifecycleConfig({ maxAgeDays: 1.5 }), /maxAgeDays/);
  assert.throws(() => parseQuestionLifecycleConfig({ enabled: "maybe" }), /enabled/);
  assert.throws(() => parseQuestionLifecycleConfig([]), /object/);
  assert.throws(() => parseQuestionLifecycleConfig({ maxOpne: 5 }), /maxOpne/);
});

test("answered: a fact must cover 80% of the question's words, and short questions never match", () => {
  const open = [
    question("q-covered", "Which database migration tool does the billing service use?"),
    question("q-partial", "Which database migration tool does the billing service use for staging?"),
    question("q-short", "Who owns billing?"),
  ];
  const facts = ["The billing service uses the Flyway database migration tool in production."];
  const answered = findAnsweredQuestions(open, facts);
  assert.equal(answered.has("q-covered"), true);
  assert.equal(answered.has("q-partial"), false, "extra unanswered words keep the question open");
  assert.equal(answered.has("q-short"), false, "fewer than four distinctive words is never an answer");
});

test("answered: a question written by the same extraction is not answered by its own facts", () => {
  const open = [question("q-new", "Which database migration tool does the billing service use?")];
  const facts = ["The billing service uses the Flyway database migration tool."];
  assert.equal(findAnsweredQuestions(open, facts, new Set(["q-new"])).size, 0);
});

test("plan: answered, expired, duplicate and overflow are each retired once, best questions kept", () => {
  const old = new Date(NOW - 40 * DAY).toISOString();
  const questions = [
    question("a", "Which database migration tool does the billing service use?", { priority: 0.9 }),
    question("b", "Is the staging cluster running the new scheduler release?", { priority: 0.8 }),
    question("dup", "Is the staging cluster running the new scheduler release yet?", { priority: 0.75 }),
    question("d", "What is the quarterly export retention policy for invoices?", { priority: 0.7 }),
    question("e", "Why does the nightly sync job skip weekend partitions?", { priority: 0.6 }),
    question("c", "Is the staging cluster running the new scheduler release now?", { priority: 0.4 }),
    question("f", "Who approved the legacy contract template last year?", { priority: 0.99, created: old }),
    question("g", "Resolved already", { resolved: true }),
  ];
  const plan = planQuestionLifecycle(questions, {
    now: NOW,
    maxOpen: 2,
    maxAgeDays: 30,
    answered: new Set(["a"]),
  });
  const reasons = Object.fromEntries(plan.retire.map((r) => [r.question.id, r.reason]));
  // `dup` is examined while the cap is still open; `c` ranks past it, so the
  // bounded planner never tokenizes it — it retires as overflow, not duplicate.
  assert.deepEqual(reasons, { a: "answered", f: "expired", dup: "duplicate", e: "overflow", c: "overflow" });
  assert.deepEqual(plan.keep.map((q) => q.id), ["b", "d"]);
});

test("plan: zero limits mean no limit, and an unreadable created date counts as oldest", () => {
  const questions = [
    question("x1", "Alpha question about the first deployment ring?"),
    question("x2", "Beta question about the second storage tier?"),
    question("x3", "Gamma question about the third network zone?", { created: "not a date" }),
  ];
  const open = planQuestionLifecycle(questions, { now: NOW, maxOpen: 0, maxAgeDays: 0 });
  assert.equal(open.retire.length, 0);
  assert.equal(open.keep.length, 3);
  const aged = planQuestionLifecycle(questions, { now: NOW, maxOpen: 0, maxAgeDays: 30 });
  assert.deepEqual(aged.retire.map((r) => [r.question.id, r.reason]), [["x3", "expired"]]);
});

test("rank: top N distinct open questions, higher priority wins a near-duplicate", () => {
  const questions = [
    question("r1", "Is the staging cluster running the new scheduler release?", { priority: 0.4 }),
    question("r2", "Is the staging cluster running the new scheduler release now?", { priority: 0.9 }),
    question("r3", "What is the quarterly export retention policy for invoices?", { priority: 0.5 }),
    question("r4", "Resolved one", { resolved: true, priority: 1 }),
    question("r5", "   ", { priority: 1 }),
  ];
  assert.deepEqual(rankOpenQuestions(questions, 5).map((q) => q.id), ["r2", "r3"]);
  assert.deepEqual(rankOpenQuestions(questions, 1).map((q) => q.id), ["r2"]);
  assert.deepEqual(rankOpenQuestions(questions, 0), []);
});

async function writeQuestionFile(dir: string, id: string, text: string, created: string, priority: number): Promise<void> {
  const body = `---\nid: "${id}"\ncreated: "${created}"\npriority: ${priority}\nresolved: false\n---\n\n${text}\n\n**Context:** test\n`;
  await writeFile(path.join(dir, `${id}.md`), body, "utf-8");
}

test("sweep: archives without deleting, keeps archive out of readQuestions, dry-run changes nothing", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-questions-sweep-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const dir = path.join(memoryDir, "questions");
    await mkdir(dir, { recursive: true });
    const old = new Date(NOW - 90 * DAY).toISOString();
    const fresh = new Date(NOW - DAY).toISOString();
    await writeQuestionFile(dir, "q-old", "Who approved the legacy contract template last year?", old, 0.9);
    await writeQuestionFile(dir, "q-best", "Which database migration tool does the billing service use?", fresh, 0.9);
    await writeQuestionFile(dir, "q-low", "Why does the nightly sync job skip weekend partitions?", fresh, 0.2);

    const dry = await sweepQuestions(storage, { maxOpen: 1, maxAgeDays: 30 }, { now: NOW, dryRun: true });
    assert.equal(dry.retired, 2);
    assert.equal((await readdir(dir)).filter((f) => f.endsWith(".md")).length, 3);

    const result = await sweepQuestions(storage, { maxOpen: 1, maxAgeDays: 30 }, { now: NOW });
    assert.deepEqual(result.byReason, { answered: 0, expired: 1, overflow: 1, duplicate: 0 });
    assert.equal(result.open, 1);
    const open = await storage.readQuestions({ unresolvedOnly: true });
    assert.deepEqual(open.map((q) => q.id), ["q-best"]);
    const archived = (await readdir(path.join(dir, "archive"))).sort();
    assert.deepEqual(archived, ["q-low.md", "q-old.md"]);
    const text = await readFile(path.join(dir, "archive", "q-old.md"), "utf-8");
    assert.match(text, /Who approved the legacy contract template/);
    assert.match(text, /archiveReason: "expired"/);
    assert.match(text, /resolved: false/);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("sweep: encrypted stores re-encrypt archived questions under the archive path AAD", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-questions-enc-"));
  const key = Buffer.alloc(32, 0x42);
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await storage.setSecureStoreKeyAndWait(key, true);
    const idBest = await storage.writeQuestion("Which database migration tool does the billing service use?", "c", 0.9);
    const idOld = await storage.writeQuestion("Who approved the legacy contract template last year?", "c", 0.5);
    const dir = path.join(memoryDir, "questions");

    const rawBest = await readFile(path.join(dir, `${idBest}.md`), "utf-8");
    assert.ok(!rawBest.includes("billing service"), "open question file is ciphertext, not plaintext");

    const result = await sweepQuestions(storage, { maxOpen: 1, maxAgeDays: 0 }, { now: NOW });
    assert.equal(result.retired, 1);
    assert.equal(result.byReason.overflow, 1);

    const archivePath = path.join(dir, "archive", `${idOld}.md`);
    const rawArchived = await readFile(archivePath, "utf-8");
    assert.ok(!rawArchived.includes("legacy contract"), "archived file is ciphertext, not plaintext");
    const decrypted = await readMaybeEncryptedFile(archivePath, key, memoryDir);
    assert.match(decrypted, /legacy contract template/);
    assert.match(decrypted, /archiveReason: "overflow"/);
    assert.equal((await storage.readQuestions({ unresolvedOnly: true })).length, 1);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("sweep: an answered question is marked resolved in cold history; maxRetire bounds one call", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-questions-answer-"));
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    const dir = path.join(memoryDir, "questions");
    await mkdir(dir, { recursive: true });
    const fresh = new Date(NOW - DAY).toISOString();
    await writeQuestionFile(dir, "q-a", "Which database migration tool does the billing service use?", fresh, 0.9);
    for (let i = 0; i < 4; i += 1) {
      await writeQuestionFile(dir, `q-x${i}`, `Distinct topic number ${i}: widget${i} gadget${i} sprocket${i}?`, fresh, 0.1);
    }
    const first = await sweepQuestions(
      storage,
      { maxOpen: 1, maxAgeDays: 0 },
      { now: NOW, maxRetire: 2, factTexts: ["The billing service uses the Flyway database migration tool."] },
    );
    assert.equal(first.retired, 2);
    assert.equal(first.byReason.answered, 1);
    assert.match(await readFile(path.join(dir, "archive", "q-a.md"), "utf-8"), /resolved: true/);
    const second = await sweepQuestions(storage, { maxOpen: 1, maxAgeDays: 0 }, { now: NOW });
    assert.equal(second.open, 1);
    assert.equal((await storage.readQuestions({ unresolvedOnly: true })).length, 1);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("persist: writes every allowed question, sweeps only when enabled, and survives a sweep failure", async () => {
  const written: string[] = [];
  let reads = 0;
  const store = {
    async writeQuestion(text: string) {
      written.push(text);
      return `q-${written.length}`;
    },
    async readQuestions(): Promise<LifecycleQuestion[]> {
      reads += 1;
      return [];
    },
    invalidateQuestionsCache() {},
  };
  const base = {
    storage: store,
    questions: [
      { question: "keep me?", context: "c", priority: 0.5 },
      { question: "blocked?", context: "c", priority: 0.5 },
    ],
    factTexts: [],
    allow: (text: string) => !text.startsWith("blocked"),
    onWritten: () => {},
  };
  const off = { enabled: false, maxOpen: 50, maxAgeDays: 30, surfaceLimit: 5 };
  await persistExtractedQuestions({ ...base, lifecycle: off });
  assert.deepEqual(written, ["keep me?"]);
  assert.equal(reads, 0, "lifecycle off never reads the store");

  await persistExtractedQuestions({ ...base, lifecycle: { ...off, enabled: true } });
  assert.equal(reads, 1);

  const failing = { ...store, async readQuestions(): Promise<LifecycleQuestion[]> { throw new Error("disk"); } };
  await persistExtractedQuestions({ ...base, storage: failing, lifecycle: { ...off, enabled: true } });
});
