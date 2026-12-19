import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writePair } from "./contradiction/contradiction-review.js";
import { applyRecencyBoost } from "./memory-age.js";
import { deduplicateRecallCandidatesByClaim } from "./recall-claim-dedup.js";
import {
  collectRecallContradictionAlerts,
  detectInBatchRecallContradictions,
  formatContradictionAlertsSection,
} from "./recall-contradiction-alerts.js";
import { shouldFilterSupersededFromRecall, shouldSupersedeExisting } from "./temporal-supersession.js";
import { isValidAsOf } from "./temporal-validity.js";
import {
  canAutoSupersedeMemory,
  classifyTruthDurability,
  shouldProtectFromRecencyDecay,
} from "./truth-durability.js";
import type { MemoryFrontmatter } from "./types.js";

test("claim-grouped recall dedup collapses 5 near-duplicate rule copies into 1 slot, freeing 4 slots", () => {
  const candidates = [
    { docid: "dup1", path: "rules/dup1.md", snippet: "Always route local inference through LiteLLM on jarvis-ml.", score: 0.99 },
    { docid: "dup2", path: "rules/dup2.md", snippet: "[Rule] Always route local inference through LiteLLM on jarvis-ml", score: 0.98 },
    { docid: "dup3", path: "rules/dup3.md", snippet: "From now on always route local inference through LiteLLM on jarvis-ml.", score: 0.97 },
    { docid: "dup4", path: "rules/dup4.md", snippet: "Rule: always route local inference through LiteLLM on jarvis-ml!", score: 0.96 },
    { docid: "dup5", path: "rules/dup5.md", snippet: "Remember to always route local inference through LiteLLM on jarvis-ml.", score: 0.95 },
    { docid: "distinct1", path: "facts/d1.md", snippet: "Mac Studio has M1 Ultra with 128 GB unified memory.", score: 0.91 },
    { docid: "distinct2", path: "facts/d2.md", snippet: "DGX Spark runs GB10 with ConnectX-7 100GbE.", score: 0.89 },
    { docid: "distinct3", path: "facts/d3.md", snippet: "Remnic server listens on port 4318 on jarvis-ml.", score: 0.87 },
    { docid: "distinct4", path: "facts/d4.md", snippet: "Basecamp project 48646031 tracks Omarchy M+.", score: 0.85 },
  ];

  const deduped = deduplicateRecallCandidatesByClaim(candidates);
  assert.equal(deduped.collapsedCount, 4);
  assert.equal(deduped.results.length, 5);
  assert.deepEqual(
    deduped.results.map((r) => r.docid),
    ["dup1", "distinct1", "distinct2", "distinct3", "distinct4"],
  );
  assert.equal(deduped.groupSizes.get("dup1"), 5);
});

test("claim-grouped dedup prefers active over superseded and preserves transition pairs when requested", () => {
  const candidates = [
    {
      id: "old-1",
      snippet: "Mac Studio runs Remnic standby on port 4318.",
      score: 0.96,
      status: "superseded",
      supersededBy: "new-1",
    },
    {
      id: "new-1",
      snippet: "Mac Studio runs Remnic standby on port 4318.",
      score: 0.9,
      status: "active",
      supersedes: "old-1",
    },
  ];

  const current = deduplicateRecallCandidatesByClaim(candidates, { preserveTransitions: false });
  assert.equal(current.results.length, 1);
  assert.equal(current.results[0].id, "new-1");

  const transition = deduplicateRecallCandidatesByClaim(candidates, { preserveTransitions: true });
  assert.equal(transition.results.length, 2);
});

test("mutable live state auto-supersedes while preserving historical as_of queries (zero deletion)", () => {
  const oldHardwareFact: MemoryFrontmatter = {
    id: "fact-hw-1",
    category: "fact",
    created: "2026-10-01T00:00:00.000Z",
    updated: "2026-10-01T00:00:00.000Z",
    source: "extraction",
    confidence: 0.9,
    confidenceTier: "explicit",
    tags: ["hardware"],
    status: "active",
    entityRef: "lab-rig",
    structuredAttributes: { gpu: "RTX 3090" },
  };

  assert.equal(classifyTruthDurability(oldHardwareFact), "mutable");
  const decision = canAutoSupersedeMemory(oldHardwareFact);
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "mutable_state_update");

  const match = shouldSupersedeExisting({
    candidate: oldHardwareFact,
    newEntityRef: "lab-rig",
    newAttributes: { gpu: "RTX 5090" },
    newCreatedAt: "2026-12-19T00:00:00.000Z",
    newMemoryId: "fact-hw-2",
  });
  assert.ok(match && match.matchedKeys.length === 1);

  const supersededOld: MemoryFrontmatter = {
    ...oldHardwareFact,
    status: "superseded",
    supersededBy: "fact-hw-2",
    supersededAt: "2026-12-19T00:00:00.000Z",
    valid_at: "2026-10-01T00:00:00.000Z",
    invalid_at: "2026-12-19T00:00:00.000Z",
  };
  assert.equal(
    shouldFilterSupersededFromRecall(supersededOld, { enabled: true, includeInRecall: false }),
    true,
    "superseded hidden from current recall",
  );
  assert.equal(
    isValidAsOf(supersededOld, Date.parse("2026-11-01T00:00:00.000Z")),
    true,
    "historical as_of query still sees old mutable truth intact (zero deletion)",
  );
  assert.equal(
    isValidAsOf(supersededOld, Date.parse("2026-12-20T00:00:00.000Z")),
    false,
    "post-supersession point in time excludes superseded record",
  );
});

test("enduring preferences and rules resist decay and silent supersession unless explicitly contradicted/corrected", () => {
  const enduringRule: MemoryFrontmatter = {
    id: "pref-pkg-1",
    category: "preference",
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-01T00:00:00.000Z",
    source: "instant-correction-rule",
    confidence: 0.95,
    confidenceTier: "explicit",
    tags: ["standing", "behavioral-rule"],
    status: "active",
    entityRef: "user-toolchain",
    structuredAttributes: { package_manager: "pnpm" },
  };

  assert.equal(classifyTruthDurability(enduringRule), "enduring");
  assert.equal(shouldProtectFromRecencyDecay(enduringRule), true);

  const silent = shouldSupersedeExisting({
    candidate: enduringRule,
    newEntityRef: "user-toolchain",
    newAttributes: { package_manager: "npm" },
    newCreatedAt: "2026-12-19T00:00:00.000Z",
    newMemoryId: "fact-incidental-1",
  });
  assert.equal(silent, null, "enduring preference must resist silent auto-supersession");

  const explicit = shouldSupersedeExisting({
    candidate: enduringRule,
    newEntityRef: "user-toolchain",
    newAttributes: { package_manager: "bun" },
    newCreatedAt: "2026-12-19T00:00:00.000Z",
    newMemoryId: "pref-pkg-2",
    explicitCorrection: true,
  });
  assert.ok(explicit && explicit.matchedKeys.length === 1);

  const baseScore = 0.85;
  const decayed = applyRecencyBoost(
    baseScore,
    { path: "prefs/pref-pkg-1.md", frontmatter: enduringRule },
    0.25,
    Date.parse("2026-12-19T00:00:00.000Z"),
    null,
  );
  assert.ok(decayed < baseScore, "raw recency boost decays 350-day-old item");
  const protectedScore = shouldProtectFromRecencyDecay(enduringRule)
    ? Math.max(baseScore, decayed)
    : decayed;
  assert.equal(protectedScore, baseScore, "enduring preference never decays below its relevance score");
});

test("contradiction alerts surface unresolved review pairs and live opposing directives (capped at 3)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-contradiction-alerts-"));
  try {
    const written = writePair(dir, {
      memoryIds: ["mem-a", "mem-b"],
      verdict: "contradicts",
      confidence: 0.94,
      rationale: "Conflicting deployment instructions for macstudio fleet script",
      detectedAt: "2026-12-19T12:00:00.000Z",
      namespace: "default",
    });

    const liveConflicts = detectInBatchRecallContradictions([
      { id: "r1", snippet: "Always use pnpm install for workspace packages", status: "active" },
      { id: "r2", snippet: "Never use pnpm install for workspace packages", status: "active" },
    ]);
    assert.equal(liveConflicts.length, 1);

    const alerts = collectRecallContradictionAlerts({
      memoryDir: dir,
      recalledResults: [
        { id: "mem-a", snippet: "Always deploy Remnic via update-remnic-fleet.sh", status: "active" },
        { id: "r1", snippet: "Always use pnpm install for workspace packages", status: "active" },
        { id: "r2", snippet: "Never use pnpm install for workspace packages", status: "active" },
      ],
      query: "how to deploy Remnic on macstudio with pnpm",
      namespace: "default",
      maxAlerts: 3,
    });
    assert.equal(alerts.length, 2);
    const rendered = formatContradictionAlertsSection(alerts);
    assert.ok(rendered);
    assert.match(rendered, /^## Contradiction Alerts/m);
    assert.ok(rendered.includes(written.pairId));
    assert.match(rendered, /live:r1::r2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deduplicateRecallCandidatesByClaim never collapses an active decision into a correction audit log", () => {
  const candidates = [
    {
      id: "correction-1",
      path: "/tmp/corrections/correction-1.md",
      score: 0.95,
      snippet:
        "Correction plan corr-1 applied (applied). Request: Reuse the checkout-session token while it is valid and mint exactly one replacement only after expiry. Classification: outdated.",
    },
    {
      id: "decision-1",
      path: "/tmp/decisions/decision-1.md",
      score: 0.88,
      snippet:
        "Decision: Checkout token retry policy — Reuse the checkout-session token while it is valid and mint exactly one replacement only after expiry.",
    },
  ];
  const deduped = deduplicateRecallCandidatesByClaim(candidates);
  assert.equal(deduped.collapsedCount, 0);
  assert.deepEqual(
    deduped.results.map((r) => r.id),
    ["correction-1", "decision-1"],
  );
});

test("pinned tag protects factual memories from both recency decay and silent auto-supersession", () => {
  assert.equal(shouldProtectFromRecencyDecay({ category: "fact", tags: ["pinned"] }), true);
  assert.equal(
    canAutoSupersedeMemory({ category: "fact", tags: ["pinned"] }).allowed,
    false,
  );
  assert.equal(
    canAutoSupersedeMemory(
      { category: "fact", tags: ["pinned"] },
      { explicitCorrection: true },
    ).allowed,
    true,
  );
});
