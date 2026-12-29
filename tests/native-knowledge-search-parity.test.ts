import test from "node:test";
import assert from "node:assert/strict";

import { searchNativeKnowledge, type NativeKnowledgeChunk } from "@remnic/core/native-knowledge";
import { legacySearchNativeKnowledge } from "../packages/remnic-core/src/testing/legacy-native-knowledge-search.js";
import { legacySearchNativeKnowledge as legacySingleNormalizationSearchNativeKnowledge } from "../packages/remnic-core/src/testing/legacy-native-knowledge-search-single-normalization.js";

const CHUNK_KINDS: NativeKnowledgeChunk["sourceKind"][] = [
  "handoff",
  "daily_summary",
  "bootstrap_doc",
  "identity",
  "memory",
  "obsidian_note",
  "automation_note",
  "workspace_doc",
];

function chunk(overrides: Partial<NativeKnowledgeChunk> & { chunkId: string }): NativeKnowledgeChunk {
  return {
    sourcePath: `/workspace/notes/${overrides.chunkId}.md`,
    title: `Note ${overrides.chunkId}`,
    sourceKind: "workspace_doc",
    startLine: 1,
    endLine: 20,
    content: "The quarterly roadmap review moved to Friday.",
    namespace: "default",
    privacyClass: "normal",
    sourceHash: `hash-${overrides.chunkId}`,
    mtimeMs: 1_700_000_000_000,
    ...overrides,
  };
}

const CORPUS: NativeKnowledgeChunk[] = [
  chunk({
    chunkId: "plain",
    content: "The quarterly roadmap review moved to Friday. The handoff notes are in the ops channel.",
  }),
  chunk({
    chunkId: "rich",
    sourceKind: "handoff",
    title: "Handoff: roadmap deadline",
    content: "Deadline for the quarterly roadmap is Friday.",
    notePath: "notes/rich",
    derivedDate: "2026-12-20",
    sessionKey: "session-42",
    workflowKey: "workflow-7",
    author: "joshua",
    agent: "remnic-agent",
    tags: ["roadmap", "deadline"],
    aliases: ["Roadmap Alias", "Friday"],
    wikilinks: ["[[plain]]"],
    backlinks: ["[[plain]]"],
  }),
  chunk({
    chunkId: "empty-fields",
    content: "",
    title: "",
    tags: [],
    aliases: [],
    wikilinks: [],
    backlinks: [],
    derivedDate: "",
    sessionKey: "",
    workflowKey: "",
    author: "",
    agent: "",
  }),
  chunk({
    chunkId: "punctuation",
    content: "!!! --- ... roadmap??? deadline!!!",
    title: "!!!",
    notePath: "!!!",
  }),
  chunk({
    chunkId: "unicode",
    content: "ÉCOLE roadmap İstanbul deadline Kelvin K sign",
    title: "Café",
    derivedDate: "2026-01-05",
  }),
  chunk({
    chunkId: "single-chars",
    content: "a b c roadmap x y z deadline",
  }),
  chunk({
    chunkId: "dup-tokens",
    content: "roadmap roadmap roadmap deadline deadline",
    tags: ["roadmap", "roadmap"],
    aliases: ["deadline"],
  }),
  chunk({
    chunkId: "temporal",
    sourceKind: "daily_summary",
    content: "Today's summary mentions the roadmap.",
    derivedDate: new Date().toISOString().slice(0, 10),
  }),
];

const QUERIES = [
  "quarterly roadmap deadline",
  "roadmap",
  "Friday",
  "roadmap deadline handoff",
  "a b c",
  "ÉCOLE roadmap",
  "İstanbul",
  "K sign",
  "!!!",
  "   ",
  "",
  "nonexistent token",
];

function assertParity(options: {
  query: string;
  chunks: NativeKnowledgeChunk[];
  maxResults: number;
  label: string;
}): void {
  const live = searchNativeKnowledge(options);
  assert.deepEqual(
    live,
    legacySearchNativeKnowledge(options),
    `live and the pre-change implementation diverged for ${options.label}`,
  );
  assert.deepEqual(
    live,
    legacySingleNormalizationSearchNativeKnowledge(options),
    `live and the single-normalization implementation diverged for ${options.label}`,
  );
}

test("searchNativeKnowledge matches the pre-change implementation on every fixture", () => {
  for (const query of QUERIES) {
    for (const maxResults of [1, 5, 50]) {
      assertParity({
        query,
        chunks: CORPUS,
        maxResults,
        label: `query ${JSON.stringify(query)} at maxResults=${maxResults}`,
      });
    }
  }
});

test("searchNativeKnowledge matches the pre-change implementation on a per-chunk basis", () => {
  for (const query of QUERIES) {
    for (const candidate of CORPUS) {
      assertParity({
        query,
        chunks: [candidate],
        maxResults: 10,
        label: `chunk ${candidate.chunkId} and query ${JSON.stringify(query)}`,
      });
    }
  }
});

test("searchNativeKnowledge matches the pre-change implementation across every source kind", () => {
  const corpus = CHUNK_KINDS.map((sourceKind, index) =>
    chunk({
      chunkId: `kind-${index}`,
      sourceKind,
      content: `roadmap deadline ${sourceKind} content`,
      aliases: [`${sourceKind} alias`],
      tags: [sourceKind],
    }),
  );
  for (const query of QUERIES) {
    assertParity({ query, chunks: corpus, maxResults: 8, label: `query ${JSON.stringify(query)}` });
  }
});
