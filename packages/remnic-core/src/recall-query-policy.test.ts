import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildRecallQueryPolicy,
  clampInstructionHeavyTokenCap,
  classifyRecallPromptShape as classifyRecallPromptKind,
  type RecallQueryPolicyConfig,
} from "./recall-query-policy.js";

function cfg(over: Partial<RecallQueryPolicyConfig> = {}): RecallQueryPolicyConfig {
  return {
    cronRecallPolicyEnabled: true,
    cronRecallNormalizedQueryMaxChars: 120,
    cronRecallInstructionHeavyTokenCap: 8,
    cronConversationRecallMode: "auto",
    ...over,
  } satisfies RecallQueryPolicyConfig;
}

function instructionHeavyPrompt(): string {
  const lines = ["goal: deploy the service", "output format: report"];
  for (let n = 0; n < 10; n++) lines.push(`- run the pnpm check ${n}`);
  while (lines.length < 24) lines.push(`filler line ${lines.length} to pass the line count`);
  lines.push("goal: report the result", "return: the report");
  return lines.join("\n");
}

test("the token cap rounds, and floors at eight; non-finite answers eight", () => {
  assert.equal(clampInstructionHeavyTokenCap(8), 8);
  assert.equal(clampInstructionHeavyTokenCap(3), 8);
  assert.equal(clampInstructionHeavyTokenCap(12.4), 12);
  assert.equal(clampInstructionHeavyTokenCap(20.6), 21);
  assert.equal(clampInstructionHeavyTokenCap(Number.NaN), 8);
  assert.equal(clampInstructionHeavyTokenCap(Number.POSITIVE_INFINITY), 8);
});

test("a plain question classifies standard; a dense instruction sheet does not", () => {
  assert.equal(classifyRecallPromptKind("what did we decide about the deploy?"), "standard");
  assert.equal(classifyRecallPromptKind(instructionHeavyPrompt()), "instruction_heavy");
});

test("four weighted signals land exactly on the standard side of the gate", () => {
  const lines = ["goal: deploy the service"];
  for (let n = 0; n < 23; n++) lines.push(`- run the pnpm check ${n}`); // 24 lines +2, 23 bullets +1, 8+ imperatives +1 = 4
  assert.equal(classifyRecallPromptKind(lines.join("\n")), "standard");
});

test("outside a cron session the policy is a full passthrough, verbatim", () => {
  const got = buildRecallQueryPolicy("  what happened in the deploy?  ", "agent:lobby", cfg());
  assert.deepEqual(got, {
    promptShape: "standard",
    retrievalQuery: "  what happened in the deploy?  ", // verbatim, un-normalized
    skipConversationRecall: false,
    retrievalBudgetMode: "full",
  });
});

test("the policy is a passthrough too when the cron policy is disabled", () => {
  const got = buildRecallQueryPolicy("deploy question", ":cron:nightly:", cfg({ cronRecallPolicyEnabled: false }));
  assert.equal(got.retrievalQuery, "deploy question");
  assert.equal(got.retrievalBudgetMode, "full");
});

test("a cron standard query collapses whitespace and truncates to the char floor", () => {
  const unit = "deploy   notes\tacross\nmany   spaces "; // runs of spaces, a tab, a newline
  const messy = unit.repeat(20);
  const got = buildRecallQueryPolicy(messy, ":cron:nightly:", cfg({ cronRecallNormalizedQueryMaxChars: 50 }));
  assert.equal(got.promptShape, "standard");
  assert.equal(got.retrievalQuery.length, 120); // the 50-char config floors to 120
  assert.equal(got.retrievalQuery, messy.replace(/\s+/g, " ").trim().slice(0, 120)); // collapsed, then truncated
  assert.equal(/[\t\n]| {2}/.test(got.retrievalQuery), false);
  assert.equal(got.retrievalBudgetMode, "full");
});

test("conversation recall follows the mode, and auto defers to the prompt shape", () => {
  const heavy = instructionHeavyPrompt();
  for (const [mode, standardSkip, heavySkip] of [
    ["auto", false, true],
    ["always", false, false],
    ["never", true, true],
  ] as const) {
    const standardGot = buildRecallQueryPolicy(
      "deploy question",
      ":cron:n:",
      cfg({ cronConversationRecallMode: mode })
    );
    const heavyGot = buildRecallQueryPolicy(heavy, ":cron:n:", cfg({ cronConversationRecallMode: mode }));
    assert.equal(standardGot.skipConversationRecall, standardSkip, `standard/${mode}`);
    assert.equal(heavyGot.skipConversationRecall, heavySkip, `heavy/${mode}`);
  }
});

test("an instruction-heavy cron query is compacted: paths stripped, identifiers kept, tokens capped", () => {
  const lines = [
    "goal: fix the build",
    "output format: short summary",
    "grounding rules: receipts only",
    "return: the summary",
    "run pnpm install in ~/services/api/src/deploy/now",
    "read the package.json and parse the lockfile",
    "include infra:deploy and infra:deploy and CRON_JOB_ID tokens",
    "omit nothing from the cache",
    "- skip the cache",
    "- parse the result",
    "- run the checks",
    "- read the log",
    "- determine the cause",
    "- include the summary",
    "- omit the noise",
    "- read the receipt",
    "- run the deploy",
    "- parse the receipt",
    "- skip the dry run",
  ];
  while (lines.length < 24) lines.push(`filler line ${lines.length}`);
  const prompt = lines.join("\n");
  // maxChars far past the token count so only the token cap can do the cutting; the fixture yields 30 unique tokens
  const got = buildRecallQueryPolicy(
    prompt,
    ":cron:n:",
    cfg({ cronRecallInstructionHeavyTokenCap: 24, cronRecallNormalizedQueryMaxChars: 4000 })
  );
  assert.equal(got.promptShape, "instruction_heavy");
  assert.equal(got.retrievalBudgetMode, "minimal");
  assert.equal(got.retrievalQuery.split(" ").length, 24); // the token cap binds
  assert.equal(got.retrievalQuery.includes("noise"), false); // token 25 fell off the end
  assert.equal(got.retrievalQuery.includes("~/services"), false); // filesystem paths stripped
  assert.equal(got.retrievalQuery.includes("infra:deploy"), true); // identifiers kept whole, lowercased
  assert.equal(got.retrievalQuery.split("infra:deploy").length - 1, 1); // deduplicated
});

test("an all-paths prompt compacts to nothing and falls back to the normalized prompt", () => {
  // instruction-heavy shape (4 headings +2, 24 lines +2, 20 bullets +1, path density +1, 16 imperatives +1 = 7)
  // whose every content word is a path or a stopword, so the compact query comes out empty
  const prompt = [
    "goal: ~/gh/aa",
    "output format: ~/of/bb",
    "data gathering: ~/dg/cc",
    "return: ~/rt/dd",
    ...Array.from({ length: 16 }, (_, n) => `- run ~/b${n}/xx`),
    "- ~/pad0/yy",
    "- ~/pad1/yy",
    "- ~/pad2/yy",
    "- ~/pad3/yy",
  ].join("\n");
  const got = buildRecallQueryPolicy(prompt, ":cron:n:", cfg({ cronRecallNormalizedQueryMaxChars: 120 }));
  assert.equal(got.promptShape, "instruction_heavy"); // the instruction-heavy path ran
  assert.equal(got.retrievalBudgetMode, "minimal");
  assert.ok(got.retrievalQuery.length > 0); // the empty compact query fell back
  assert.equal(got.retrievalQuery, prompt.replace(/\s+/g, " ").trim().slice(0, 120)); // to the normalized prompt
});

test("the empty prompt answers an empty query, not a crash", () => {
  const got = buildRecallQueryPolicy("", ":cron:n:", cfg());
  assert.equal(got.retrievalQuery, "");
  assert.equal(got.promptShape, "standard");
});
