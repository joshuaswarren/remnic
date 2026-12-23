import assert from "node:assert/strict";
import test from "node:test";
import { ARMS, type ComponentId, withoutArm } from "./arms.js";
import type { Sample } from "./runner.js";
import { compareArms, isCorrect, recommend } from "./score.js";
import { SUITES, type SuiteId } from "./tasks.js";

/** Every arm answers every task correctly at 100 input tokens unless `change` says otherwise. */
function samples(
  tasksPerSuite: number,
  change: (arm: string, suite: SuiteId, task: number) => Partial<Sample> = () => ({}),
): Sample[] {
  return SUITES.flatMap((suite) =>
    Array.from({ length: tasksPerSuite }, (_, task) =>
      ARMS.map((arm) => ({
        taskId: `${suite}-${task}`,
        suite,
        trial: 0,
        arm: arm.id,
        correct: 1,
        inputTokens: 100,
        outputTokens: 10,
        scaffoldMs: 0,
        modelMs: 5,
        ...change(arm.id, suite, task),
      }))).flat());
}

function verdictFor(rows: Sample[], component: ComponentId) {
  const { recommendations, pruneFirst } = recommend(rows, { margin: 0.1, seed: 1 });
  const found = recommendations.find((entry) => entry.component === component);
  assert.ok(found);
  return { ...found, pruneFirst };
}

const SNIPPET = "codegraph_get_snippet";
const TRACE = "codegraph_trace_path";

test("grading reads only the last ANSWER line", () => {
  assert.equal(isCorrect("ANSWER: wrongName\nOn reflection:\n**ANSWER: `joinFrame()`.**", "joinFrame"), true);
  assert.equal(isCorrect("ANSWER: joinFrame\nANSWER: unknown", "joinFrame"), false);
  assert.equal(isCorrect("It is joinFrame.", "joinFrame"), false);
  assert.equal(isCorrect("ANSWER: joinFrameToken", "joinFrame"), false);
  assert.equal(isCorrect("ANSWER:", "joinFrame"), false);
  // Lowercasing "İ" makes the text longer, so an offset found in lowercased text is wrong here.
  assert.equal(isCorrect("İİ\nANSWER: 42", "42"), true);
});

test("trials of one task count as one task", () => {
  const once = samples(4, (arm) => ({ correct: arm === "zero" ? 0 : 1 }));
  const thrice = [0, 1, 2].flatMap((trial) => once.map((sample) => ({ ...sample, trial })));
  assert.equal(compareArms(thrice, "full", "zero", 1)?.tasks, 16);
  assert.deepEqual(compareArms(thrice, "full", "zero", 1), compareArms(once, "full", "zero", 1));
});

test("no observed change is not reported as certainty", () => {
  assert.deepEqual(compareArms(samples(8), "full", "zero", 1)?.accuracyCi, { lower: -3 / 32, upper: 3 / 32 });
});

test("a component with cost and no gain is pruned only when there are enough tasks to say so", () => {
  const costly = (arm: string) => ({ inputTokens: arm === withoutArm(SNIPPET) ? 60 : 100 });
  const enough = verdictFor(samples(8, costly), SNIPPET);
  assert.equal(enough.verdict, "prune");
  assert.equal(enough.overall.inputTokenDelta, 40);
  assert.equal(enough.pruneFirst, SNIPPET);

  const tooFew = verdictFor(samples(4, costly), SNIPPET);
  assert.equal(tooFew.verdict, "inconclusive");
  assert.equal(tooFew.pruneFirst, null);
});

test("a component that adds nothing to the prompt is not called drag", () => {
  assert.equal(verdictFor(samples(8), SNIPPET).verdict, "inconclusive");
});

test("a component that helps one suite is gated to it, or kept if it costs nothing elsewhere", () => {
  const helps = (costSuites: readonly SuiteId[]) =>
    samples(8, (arm, suite) =>
      arm === withoutArm(TRACE)
        ? { correct: suite === "code-unseen" ? 0 : 1, inputTokens: costSuites.includes(suite) ? 50 : 100 }
        : {});
  const gated = verdictFor(helps(["code-unseen", "code-in-prompt"]), TRACE);
  assert.equal(gated.verdict, "gate");
  assert.deepEqual(gated.onlyFor, ["code-unseen"]);
  assert.match(gated.reason, /code-in-prompt/);
  assert.equal(verdictFor(helps(["code-unseen"]), TRACE).verdict, "keep");
});

test("a few tasks that change the same way are not evidence that a component helps", () => {
  const helpedTasks = (count: number) =>
    verdictFor(samples(8, (arm, suite, task) =>
      arm === withoutArm(TRACE)
        ? { correct: suite === "code-unseen" && task < count ? 0 : 1, inputTokens: 50 }
        : {}), TRACE);
  // The bootstrap interval alone excludes zero here, but five changes out of five happen by chance in 1 of 16 cases.
  const five = helpedTasks(5);
  assert.ok((five.suites["code-unseen"]?.accuracyCi.lower ?? 0) > 0);
  assert.equal(five.suites["code-unseen"]?.signTestP, 0.0625);
  assert.equal(five.verdict, "inconclusive");

  const six = helpedTasks(6);
  assert.equal(six.verdict, "gate");
  assert.deepEqual(six.onlyFor, ["code-unseen"]);
  assert.equal(six.suites["code-unseen"]?.tasksBetter, 6);
  assert.equal(six.suites["code-unseen"]?.tasksWorse, 0);
});

test("a component that lowers accuracy is pruned even when it is free", () => {
  const harmful = verdictFor(samples(8, (arm, _suite, task) => ({ correct: arm !== withoutArm(TRACE) && task < 4 ? 0 : 1 })), TRACE);
  assert.equal(harmful.verdict, "prune");
  assert.equal(harmful.reason, "lowers accuracy");
});

test("a gain confined to one suite blocks pruning even when the average hides it", () => {
  const rows = samples(8, (arm, suite, task) =>
    arm === withoutArm(TRACE)
      ? { correct: suite === "code-unseen" && task === 0 ? 0 : 1, inputTokens: 50 }
      : {});
  assert.equal(verdictFor(rows, TRACE).verdict, "inconclusive");
});
