import assert from "node:assert/strict";
import test from "node:test";

import {
  applyCounterfactualAttribution,
  assertRecallXrayAttributionRequest,
  recallVerdictModel,
} from "./access-recall-xray-attribution.js";
import { buildXraySnapshot, type RecallXrayResult } from "./recall-xray.js";
import { renderXrayMarkdown, renderXrayText } from "./recall-xray-renderer.js";
import { judgeAnswerSources, MAX_SUSPECTS, type VerdictMemory, type VerdictModel } from "./recall-xray-verdict.js";
import { parseConfig } from "./config.js";
import type { ContradictionJudgeClient } from "./contradiction/contradiction-judge.js";
import type { MemoryFile } from "./types.js";

const OLD: VerdictMemory = { id: "old", text: "The boiler service costs 320 euros.", assertedAt: "2025-02-01T00:00:00Z" };
const NEW: VerdictMemory = { id: "new", text: "The boiler service now costs 380 euros.", assertedAt: "2026-09-01T00:00:00Z" };
const GYM: VerdictMemory = { id: "gym", text: "The gym opens at 7.", assertedAt: "2026-01-01T00:00:00Z" };
const QUERY = "What does the boiler service cost?";

/** A stand-in for the model: it answers from the first memory listed in `preference` that is in the notes. */
function reader(preference: Array<[VerdictMemory, string]>, contradicts = true) {
  const asked: string[] = [];
  const judged: string[] = [];
  const model: VerdictModel = {
    async ask(_system, user) {
      asked.push(user);
      return preference.find(([memory]) => user.includes(memory.text))?.[1] ?? "unknown";
    },
    async contradicts(a, b) {
      judged.push(`${a.id}/${b.id}`);
      return contradicts;
    },
  };
  return { model, asked, judged };
}

test("flags the memory an answer hangs on when a newer memory contradicts it", async () => {
  const { model, judged } = reader([[OLD, "320 euros"], [NEW, "380 euros"]]);
  const result = await judgeAnswerSources({ query: QUERY, memories: [GYM, OLD, NEW], model });
  assert.equal(result.status, "judged");
  assert.equal(result.answer, "320 euros");
  assert.deepEqual([...result.verdicts], [
    [1, { outcome: "outdated", flagged: true, answerWithout: "380 euros", conflictsWith: "new" }],
  ]);
  assert.deepEqual(judged, ["old/new"]);
  assert.equal(result.modelCalls, 3); // one answer, one re-ask, one judgement
});

test("never flags the newest memory, although leaving it out changes the answer too", async () => {
  const { model } = reader([[NEW, "380 euros"], [OLD, "320 euros"]]);
  const { verdicts } = await judgeAnswerSources({ query: QUERY, memories: [OLD, NEW], model });
  assert.deepEqual(verdicts.get(1), { outcome: "conflict", flagged: false, answerWithout: "320 euros", conflictsWith: "old" });
  assert.equal(verdicts.has(0), false);
});

test("a sole source is named, not flagged", async () => {
  const { model, judged } = reader([[OLD, "320 euros"]]);
  const { verdicts } = await judgeAnswerSources({ query: QUERY, memories: [OLD, GYM], model });
  assert.deepEqual([...verdicts], [[0, { outcome: "source", flagged: false, answerWithout: null }]]);
  assert.deepEqual(judged, []);
});

test("a memory whose answer another memory repeats gets no verdict and no second question", async () => {
  const twin: VerdictMemory = { ...NEW, id: "twin", text: "We paid 320 euros for the boiler service." };
  const { model, asked } = reader([[OLD, "320 euros"], [twin, "320 euros"]]);
  const { verdicts } = await judgeAnswerSources({ query: QUERY, memories: [OLD, twin], model });
  assert.equal(verdicts.size, 0);
  assert.equal(asked.length, 1);
});

test("a different answer that does not contradict is not flagged: another year, another person", async () => {
  const anna: VerdictMemory = { id: "anna", text: "Anna's bike is green.", assertedAt: "2025-05-01T00:00:00Z" };
  const ben: VerdictMemory = { id: "ben", text: "Ben's bike is orange.", assertedAt: "2026-05-01T00:00:00Z" };
  const { model } = reader([[anna, "green"], [ben, "orange"]], false);
  const { verdicts } = await judgeAnswerSources({ query: "What color is Anna's bike?", memories: [anna, ben], model });
  assert.deepEqual(verdicts.get(0), { outcome: "source", flagged: false, answerWithout: "orange" });
});

test("equal, missing and unreadable dates never flag", async () => {
  for (const [oldDate, newDate] of [
    [OLD.assertedAt, OLD.assertedAt],
    [undefined, NEW.assertedAt],
    [OLD.assertedAt, undefined],
    ["not a date", NEW.assertedAt],
  ]) {
    const { model } = reader([[OLD, "320 euros"], [NEW, "380 euros"]]);
    const memories = [{ ...OLD, assertedAt: oldDate }, { ...NEW, assertedAt: newDate }];
    const { verdicts } = await judgeAnswerSources({ query: QUERY, memories, model });
    assert.equal(verdicts.get(0)?.outcome, "conflict", `${oldDate} vs ${newDate}`);
    assert.equal(verdicts.get(0)?.flagged, false);
  }
});

test("an answer no other memory states is the model's invention, not a contradiction", async () => {
  const { judged } = reader([]);
  const model: VerdictModel = {
    ask: async (_system, user) => (user.includes(OLD.text) ? "320 euros" : "500 euros"),
    contradicts: async () => assert.fail("nothing states 500 euros"),
  };
  const { verdicts } = await judgeAnswerSources({ query: QUERY, memories: [OLD, GYM], model });
  assert.deepEqual(verdicts.get(0), { outcome: "source", flagged: false, answerWithout: null });
  assert.deepEqual(judged, []);
});

test("an answer joined from two memories blames neither", async () => {
  const course: VerdictMemory = { id: "course", text: "Emil takes the pottery course." };
  const price: VerdictMemory = { id: "price", text: "The sailing course costs 210 euros." };
  const model: VerdictModel = { ask: async () => "pottery, 210 euros", contradicts: async () => true };
  const { verdicts } = await judgeAnswerSources({ query: "What does Emil take?", memories: [course, price], model });
  assert.equal(verdicts.size, 0);
});

test("judges nothing when the model does not reproduce the supplied answer, has none, or is down", async () => {
  const { model } = reader([[NEW, "380 euros"], [OLD, "320 euros"]]);
  const other = await judgeAnswerSources({ query: QUERY, answer: "It costs 320 euros.", memories: [OLD, NEW], model });
  assert.deepEqual([other.status, other.verdicts.size, other.modelCalls], ["not_reproduced", 0, 1]);
  const same = await judgeAnswerSources({ query: QUERY, answer: "It costs 380 euros.", memories: [OLD, NEW], model });
  assert.equal(same.status, "judged");
  const none = await judgeAnswerSources({ query: QUERY, memories: [GYM], model });
  assert.deepEqual([none.status, none.answer], ["no_answer", null]);
  const down = await judgeAnswerSources({ query: QUERY, memories: [OLD], model: { ...model, ask: async () => null } });
  assert.deepEqual([down.status, down.verdicts.size], ["model_unavailable", 0]);
  const empty = await judgeAnswerSources({ query: QUERY, memories: [], model });
  assert.deepEqual([empty.status, empty.modelCalls], ["no_answer", 0]);
});

test("a model that fails halfway leaves no flag behind", async () => {
  let calls = 0;
  const model: VerdictModel = { ask: async () => (calls++ === 0 ? "320 euros" : null), contradicts: async () => true };
  const result = await judgeAnswerSources({ query: QUERY, memories: [OLD, NEW], model });
  assert.deepEqual([result.status, result.verdicts.size], ["model_unavailable", 0]);
});

test("model calls stay bounded as recall grows, and an abort stops them", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ...GYM, id: `m${i}`, text: `Note ${i} about the garden.` }));
  const { model, asked } = reader([[OLD, "320 euros"], [NEW, "380 euros"]]);
  await judgeAnswerSources({ query: QUERY, memories: [...many, OLD, NEW], model });
  assert.ok(asked.length <= 1 + MAX_SUSPECTS);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    judgeAnswerSources({ query: QUERY, memories: [OLD], model, abortSignal: controller.signal }),
    /aborted/,
  );
});

test("a thousands separator is not a different answer", async () => {
  const a: VerdictMemory = { ...OLD, text: "The roof cost 12,500 euros." };
  const b: VerdictMemory = { ...NEW, text: "We paid 12500 euros for the roof." };
  const { model } = reader([[a, "12,500 euros"], [b, "12500 euros"]]);
  assert.equal((await judgeAnswerSources({ query: "What did the roof cost?", memories: [a, b], model })).verdicts.size, 0);
});

function snapshotOf(memories: VerdictMemory[]) {
  const results = memories.map(({ id }): RecallXrayResult => ({
    memoryId: id,
    path: `facts/${id}.md`,
    servedBy: "hybrid",
    scoreDecomposition: { final: 0.5 },
    admittedBy: [],
  }));
  return buildXraySnapshot({ query: QUERY, results });
}

function storageOf(memories: VerdictMemory[]) {
  return async () => ({
    async readMemoryByPath(path: string): Promise<MemoryFile | null> {
      const memory = memories.find(({ id }) => path === `facts/${id}.md`);
      if (!memory) return null;
      const created = memory.assertedAt ?? "";
      // SAFETY: the diagnostic reads only content, created and valid_at.
      return { path, content: memory.text, frontmatter: { id: memory.id, created } } as MemoryFile;
    },
  });
}

test("recall X-ray carries the verdict and shows it in text and markdown", async () => {
  const snapshot = snapshotOf([OLD, NEW]);
  const { model } = reader([[OLD, "320 euros"], [NEW, "380 euros"]]);
  await applyCounterfactualAttribution({
    snapshot,
    query: QUERY,
    request: { attribution: "counterfactual-answer" },
    resolveNamespace: (ns) => ns,
    defaultNamespace: "default",
    getStorage: storageOf([OLD, NEW]),
    model,
  });
  assert.deepEqual(snapshot.counterfactualAttribution?.answerCheck, { answer: "320 euros", status: "judged", modelCalls: 3 });
  assert.equal(snapshot.counterfactualAttribution?.target, "answer");
  assert.equal(snapshot.results[0]?.counterfactualAttribution?.verdict?.flagged, true);
  assert.equal(snapshot.results[1]?.counterfactualAttribution?.verdict, undefined);
  const copy = buildXraySnapshot({ query: QUERY, results: snapshot.results });
  assert.equal(copy.results[0]?.counterfactualAttribution?.verdict?.conflictsWith, "new");
  for (const text of [renderXrayText(snapshot), renderXrayMarkdown(snapshot)]) {
    assert.match(text, /FLAGGED outdated: contradicted by the newer new; without it: "380 euros"/);
  }
});

test("the lexical mode calls no model and carries no verdict", async () => {
  const snapshot = snapshotOf([OLD, NEW]);
  await applyCounterfactualAttribution({
    snapshot,
    query: QUERY,
    request: { attribution: "counterfactual-logprob" },
    resolveNamespace: (ns) => ns,
    defaultNamespace: "default",
    getStorage: storageOf([OLD, NEW]),
    model: { ask: async () => assert.fail("no model"), contradicts: async () => assert.fail("no model") },
  });
  assert.equal(snapshot.counterfactualAttribution?.answerCheck, undefined);
  assert.doesNotMatch(renderXrayText(snapshot), /answer check/);
});

test("the request accepts both modes and names them when it refuses one", () => {
  assertRecallXrayAttributionRequest({ attribution: "counterfactual-answer", attributionAnswer: "320 euros" });
  assert.throws(() => assertRecallXrayAttributionRequest({ attribution: "answer" }), /counterfactual-answer/);
});

test("the production model reads the judge's verdict, and a judge that is down is not a contradiction", async () => {
  const replies = (judge: string | null): ContradictionJudgeClient => ({
    async chatCompletion(messages, options) {
      if (options?.operation !== "contradiction-judge") return { content: "320 euros" };
      const pairKey = /pairKey: "([^"]+)"/.exec(messages[1]!.content)![1];
      return judge === null ? null : { content: JSON.stringify([{ pairKey, verdict: judge, rationale: "r", confidence: 0.9 }]) };
    },
  });
  const config = parseConfig({});
  assert.equal(await recallVerdictModel(replies("contradicts"), config).ask("s", "u"), "320 euros");
  assert.equal(await recallVerdictModel(replies("contradicts"), config).contradicts(OLD, NEW), true);
  assert.equal(await recallVerdictModel(replies("independent"), config).contradicts(OLD, NEW), false);
  assert.equal(await recallVerdictModel(replies(null), config).contradicts(OLD, NEW), false);
});
