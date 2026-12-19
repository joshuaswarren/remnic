import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { searchVerifiedSemanticRules } from "../semantic-rule-verifier.js";
import { StorageManager } from "../storage.js";
import {
  INSTANT_RULE_SOURCE,
  canonicalizeBehavioralRuleKey,
  detectInstantCorrectionRules,
  extractBehavioralRuleCandidate,
  promoteInstantBehavioralRule,
} from "./instant-rule-promoter.js";

test("extractBehavioralRuleCandidate promotes explicit behavioral directives and rejects anti-fixtures", () => {
  const directive = extractBehavioralRuleCandidate({
    text: "From now on, always run pnpm check-types before pushing a PR.",
    kind: "correction",
  });
  assert.ok(directive, "expected behavioral directive candidate");
  assert.match(directive.ruleContent, /Always run pnpm check-types before pushing a PR\./i);
  assert.ok(directive.tags.includes("behavioral-rule"));
  assert.ok(directive.tags.includes("instant-rule"));
  assert.ok(directive.confidence >= 0.9);

  // Anti-fixture: hypothetical
  assert.equal(
    extractBehavioralRuleCandidate({
      text: "What if we always ran tests on Sunday?",
      kind: "correction",
    }),
    null,
  );

  // Anti-fixture: quoted speech
  assert.equal(
    extractBehavioralRuleCandidate({
      text: 'The docs said "never use global state" in the example.',
      kind: "correction",
    }),
    null,
  );

  // Anti-fixture: self-resolving retraction
  assert.equal(
    extractBehavioralRuleCandidate({
      text: "Never mind, scratch that, the original was right.",
      kind: "correction",
    }),
    null,
  );

  // Anti-fixture: question in outcome/feedback
  assert.equal(
    extractBehavioralRuleCandidate({
      text: "Why did this recall miss the config key?",
      kind: "feedback",
    }),
    null,
  );
});

test("detectInstantCorrectionRules scans user turns only and deduplicates by canonical key", () => {
  const candidates = detectInstantCorrectionRules([
    { role: "assistant", content: "Always use npm install in this repo." },
    { role: "user", content: "Never use npm install here; use pnpm instead of npm." },
    { role: "user", content: "Actually, never use npm install here; use pnpm instead of npm!" },
  ]);
  assert.equal(candidates.length, 1);
  assert.equal(
    candidates[0].canonicalKey,
    canonicalizeBehavioralRuleKey("Never use npm install here; use pnpm instead of npm."),
  );
});

test("promoteInstantBehavioralRule persists pinned rule, reinforces duplicates, and surfaces immediately in verified-rules recall", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-instant-rule-"));
  try {
    const storage = new StorageManager(dir);

    const candidate = extractBehavioralRuleCandidate({
      text: "Always route local inference through LiteLLM on jarvis-ml.",
      kind: "correction",
    });
    assert.ok(candidate);

    const first = await promoteInstantBehavioralRule(storage, {
      candidate,
      origin: "user-correction",
    });
    assert.equal(first.action, "promoted");
    assert.ok(first.memoryId);

    const stored = await storage.getMemoryById(first.memoryId);
    assert.ok(stored);
    assert.equal(stored.frontmatter.category, "rule");
    assert.equal(stored.frontmatter.source, INSTANT_RULE_SOURCE);
    assert.ok((stored.frontmatter.tags ?? []).includes("standing"));
    assert.ok((stored.frontmatter.tags ?? []).includes("behavioral-rule"));
    assert.equal(stored.frontmatter.lifecycleState, "active");

    // Second identical/near-duplicate correction reinforces instead of duplicating
    const repeatCandidate = extractBehavioralRuleCandidate({
      text: "From now on always route local inference through LiteLLM on jarvis-ml",
      kind: "outcome",
    });
    assert.ok(repeatCandidate);
    const second = await promoteInstantBehavioralRule(storage, {
      candidate: repeatCandidate,
      origin: "task-outcome",
    });
    assert.equal(second.action, "reinforced");
    assert.equal(second.memoryId, first.memoryId);
    assert.ok(second.confidence > first.confidence);

    const allRules = (await storage.readAllMemories()).filter(
      (m) => m.frontmatter.category === "rule",
    );
    assert.equal(allRules.length, 1, "must not create duplicate rule memories");

    // Immediate recall via searchVerifiedSemanticRules (even in instantOnly mode)
    const recalled = await searchVerifiedSemanticRules({
      memoryDir: dir,
      query: "how should we route local inference on jarvis-ml",
      maxResults: 3,
      instantOnly: true,
    });
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0].rule.frontmatter.id, first.memoryId);
    assert.equal(recalled[0].verificationStatus, "verified");
    assert.ok(recalled[0].score > 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extractBehavioralRuleCandidate promotes failure outcome lessons and negative feedback notes", () => {
  const fromOutcome = extractBehavioralRuleCandidate({
    text: "Run pre-boot-verify before rebooting any test kernel on lab Macs.",
    kind: "outcome",
  });
  assert.ok(fromOutcome);
  assert.equal(fromOutcome.originKind, "outcome");
  assert.ok(fromOutcome.tags.includes("origin:outcome"));

  assert.equal(
    extractBehavioralRuleCandidate({
      text: "HTTP 502 upstream gateway error on port 4399",
      kind: "outcome",
    }),
    null,
    "bare error string without actionable directive must not promote as a standing rule",
  );

  const fromFeedback = extractBehavioralRuleCandidate({
    text: "Check PR #3846 formatting with biome before pushing.",
    kind: "feedback",
  });
  assert.ok(fromFeedback);
  assert.equal(fromFeedback.originKind, "feedback");
  assert.ok(fromFeedback.tags.includes("origin:feedback"));
});
