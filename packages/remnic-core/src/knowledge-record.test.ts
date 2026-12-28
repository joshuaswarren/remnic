import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { z } from "zod";

import { memoryStoreRequestSchema } from "./access-schema.js";
import { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import { composeKnowledgeRecord, knowledgeKindOf } from "./knowledge-record.js";
import { RecallResultFormatter } from "./orchestration/recall-result-formatter.js";
import { Orchestrator } from "./orchestrator.js";

const CLAIM = "The importer accepts gzip input.";

function issues(body: z.input<typeof memoryStoreRequestSchema> | { content: string; knowledge: string; evidence: string }): string[] {
  const parsed = memoryStoreRequestSchema.safeParse(body);
  return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

test("the same claim confirmed and ruled out become two texts that cannot be confused", () => {
  const fact = memoryStoreRequestSchema.parse({ content: CLAIM, knowledge: "know_fact", evidence: "import a.gz -> 40 rows", tags: ["importer"] });
  const fail = memoryStoreRequestSchema.parse({ content: CLAIM, knowledge: "know_fail", evidence: "import a.gz -> bad magic" });
  assert.equal(fact.content, `Verified fact: ${CLAIM}\nEvidence for this verified fact: import a.gz -> 40 rows`);
  assert.equal(fail.content, `Ruled out: ${CLAIM}\nEvidence this is ruled out: import a.gz -> bad magic`);
  assert.deepEqual(fact.tags, ["know_fact", "importer"]);
  assert.deepEqual([knowledgeKindOf(fact), knowledgeKindOf(fail)], ["know_fact", "know_fail"]);
  assert.equal("knowledge" in fact || "evidence" in fact, false);
});

test("every line names its kind, also when the input has line breaks", () => {
  const { content } = composeKnowledgeRecord({ kind: "know_fail", claim: "a\nb", evidence: "line one\n\nline two" });
  for (const line of content.split("\n")) assert.match(line, /ruled out/i);
});

test("a guess is refused: a kind needs evidence, evidence needs a kind, and the tags are reserved", () => {
  assert.match(issues({ content: CLAIM, knowledge: "know_fact" }).join(), /evidence: knowledge "know_fact" needs evidence/);
  assert.match(issues({ content: CLAIM, knowledge: "know_fail", evidence: "   " }).join(), /evidence/);
  assert.match(issues({ content: CLAIM, evidence: "seen" }).join(), /knowledge: evidence needs knowledge/);
  assert.match(issues({ content: CLAIM, knowledge: "maybe", evidence: "seen" }).join(), /knowledge/);
  const reserved = /tags: know_fact and know_fail are reserved/;
  assert.match(issues({ content: CLAIM, tags: ["know_fact"] }).join(), reserved);
  assert.match(issues({ content: CLAIM, knowledge: "know_fact", evidence: "seen", tags: ["know_fail"] }).join(), reserved);
});

test("the parsed envelope re-parses unchanged: the access boundary re-validates transport output", () => {
  const first = memoryStoreRequestSchema.parse({ content: CLAIM, knowledge: "know_fact", evidence: "import a.gz -> 40 rows", tags: ["importer"] });
  const second = memoryStoreRequestSchema.safeParse(first);
  assert.equal(second.success, true);
  if (second.success) assert.deepEqual(second.data, first);
});

test("a conflicting explicit kind cannot borrow a composed record's reserved tag", () => {
  const reserved = /tags: know_fact and know_fail are reserved/;
  const content = `Verified fact: ${CLAIM}\nEvidence for this verified fact: import a.gz -> 40 rows`;
  assert.match(issues({ content, knowledge: "know_fail", evidence: "bad magic", tags: ["know_fact"] }).join(), reserved);
});

test("a folded record needs non-empty claim and evidence values", () => {
  const reserved = /tags: know_fact and know_fail are reserved/;
  assert.match(issues({ content: "Verified fact: \nEvidence for this verified fact: seen", tags: ["know_fact"] }).join(), reserved);
  assert.match(issues({ content: `Verified fact: ${CLAIM}\nEvidence for this verified fact:   `, tags: ["know_fact"] }).join(), reserved);
});

test("a whitespace-only raw claim is refused before folding, for both kinds", () => {
  assert.match(issues({ content: "   ", knowledge: "know_fact", evidence: "seen" }).join("\n"), /content: knowledge "know_fact" needs a non-empty claim/);
  assert.match(issues({ content: " \n\t ", knowledge: "know_fail", evidence: "seen" }).join("\n"), /content: knowledge "know_fail" needs a non-empty claim/);
  const padded = memoryStoreRequestSchema.parse({ content: `  ${CLAIM}  `, knowledge: "know_fact", evidence: "seen" });
  assert.equal(padded.content, `Verified fact: ${CLAIM}\nEvidence for this verified fact: seen`);
});

test("a record sent again with its own tag is the same record", () => {
  const record = { content: CLAIM, knowledge: "know_fail" as const, evidence: "bad magic", tags: ["importer"] };
  const first = memoryStoreRequestSchema.parse(record);
  const again = memoryStoreRequestSchema.parse({ ...record, tags: first.tags });
  assert.deepEqual(again, first);
});

test("a write without the new fields parses to exactly what it did before", () => {
  const body = { content: CLAIM, category: "fact", tags: ["importer"], entityRef: "importer" };
  assert.deepEqual(memoryStoreRequestSchema.parse(body), body);
  assert.equal(knowledgeKindOf({ tags: ["importer"] }), undefined);
  assert.equal(knowledgeKindOf({}), undefined);
});

test("stored through the service: a dead end neither retires nor duplicates the fact, and recall labels both", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-knowledge-"));
  try {
    const config = parseConfig({ memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: false, temporalSupersessionEnabled: true });
    const orchestrator = new Orchestrator(config);
    await orchestrator.initialize();
    const service = new EngramAccessService(orchestrator);
    const store = (knowledge: "know_fact" | "know_fail", evidence: string) =>
      service.memoryStore(memoryStoreRequestSchema.parse({ content: CLAIM, knowledge, evidence, entityRef: "importer" }));
    const fact = await store("know_fact", "import a.gz -> 40 rows");
    const fail = await store("know_fail", "import b.gz -> bad magic");
    assert.deepEqual([fact.status, fail.status], ["stored", "stored"]);
    assert.equal((await store("know_fail", "import b.gz -> bad magic")).status, "duplicate");

    const memories = await (await orchestrator.getStorage(config.defaultNamespace)).readAllMemories();
    assert.deepEqual(memories.map((m) => knowledgeKindOf(m.frontmatter)).sort(), ["know_fact", "know_fail"]);
    for (const { frontmatter } of memories) assert.equal(frontmatter.status ?? "active", "active");

    const shown = new RecallResultFormatter(config).formatQmdResults(
      "Memories",
      memories.map((m) => ({ docid: m.frontmatter.id, path: m.path, snippet: m.content, score: 1 })),
    );
    assert.match(shown, /Verified fact: The importer accepts gzip input\./);
    assert.match(shown, /Ruled out: The importer accepts gzip input\./);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
