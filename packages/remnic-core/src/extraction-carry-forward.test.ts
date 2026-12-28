import assert from "node:assert/strict";
import test from "node:test";

import {
  buildExtractionInstructions,
  KNOWN_ENTITIES_PROMPT_BUDGET_CHARS,
  selectKnownEntitiesForPrompt,
} from "./extraction-prompt.js";
import { memoizeExistingEntities } from "./extraction-entities-source.js";
import { extractChunkedExtraction } from "./orchestration/extraction-run-helpers.js";
import { parseConfig } from "./config.js";
import type { BufferTurn, ExtractionResult } from "./types.js";

const emptyResult = (): ExtractionResult => ({
  facts: [],
  profileUpdates: [],
  entities: [],
  questions: [],
});

const defaultConfig = parseConfig({});
const chunkConfig = parseConfig({ extractionPromptMaxChars: 50 });

const turn = (content: string): BufferTurn => ({
  content,
  role: "user",
  timestamp: "2026-12-01T00:00:00Z",
});

test("selectKnownEntitiesForPrompt returns short lists unchanged", () => {
  const entities = ["acme-corp", "person-jane-doe"];
  assert.deepEqual(selectKnownEntitiesForPrompt(entities, "nothing relevant"), entities);
});

test("selectKnownEntitiesForPrompt returns empty for no entities", () => {
  assert.deepEqual(selectKnownEntitiesForPrompt([], "conversation"), []);
});

test("selectKnownEntitiesForPrompt caps oversized lists with mentioned names first", () => {
  const entities = Array.from({ length: 300 }, (_, i) => `entity-${String(i).padStart(4, "0")}`);
  entities[250] = "acme-corp";
  const conversation = "we shipped the acme corp integration today";
  const selected = selectKnownEntitiesForPrompt(entities, conversation);
  assert.ok(selected.join(", ").length <= KNOWN_ENTITIES_PROMPT_BUDGET_CHARS);
  assert.equal(selected[0], "acme-corp");
  assert.ok(selected.length < entities.length);
});

test("rendered KNOWN ENTITIES block stays bounded on huge stores", () => {
  const entities = Array.from({ length: 7000 }, (_, i) => `entity-name-${i}`);
  const prompt = buildExtractionInstructions(defaultConfig, entities, false, "unrelated conversation");
  assert.ok(prompt.length < 20000);
  assert.match(prompt, /KNOWN ENTITIES/);
});

test("a single oversized name never empties the selection", () => {
  const oversized = `x`.repeat(KNOWN_ENTITIES_PROMPT_BUDGET_CHARS * 2);
  const entities = [oversized, "acme-corp", "person-jane-doe"];
  const selected = selectKnownEntitiesForPrompt(entities, "we talk about acme corp a lot");
  assert.ok(selected.includes("acme-corp"));
  assert.ok(selected.includes("person-jane-doe"));
  assert.ok(!selected.includes(oversized));
});

test("memoizeExistingEntities resolves array sources without wrapping", async () => {
  const resolve = memoizeExistingEntities(["a", "b"]);
  assert.deepEqual(await resolve(), ["a", "b"]);
  assert.deepEqual(await resolve(), ["a", "b"]);
});

test("memoizeExistingEntities resolves thunk sources exactly once", async () => {
  let calls = 0;
  const source = async () => {
    calls += 1;
    return ["only"];
  };
  const resolve = memoizeExistingEntities(source);
  await Promise.all([resolve(), resolve(), resolve()]);
  assert.equal(calls, 1);
});

test("memoizeExistingEntities resolves undefined to an empty list", async () => {
  assert.deepEqual(await memoizeExistingEntities(undefined)(), []);
});

test("chunked extraction never resolves the carry-forward on an all-local run", async () => {
  let sourceCalls = 0;
  const source = async () => {
    sourceCalls += 1;
    return ["store-entity"];
  };
  const seen: Array<string[] | (() => Promise<string[]>) | undefined> = [];
  const engine = {
    extract: async (
      _turns: BufferTurn[],
      entities?: string[] | (() => Promise<string[]>),
    ) => {
      seen.push(entities);
      return emptyResult();
    },
  };
  const turns = [turn("a".repeat(60)), turn("b".repeat(60))];
  await extractChunkedExtraction(engine, chunkConfig, turns, source);
  assert.equal(seen.length, 2);
  for (const entities of seen) assert.ok(!Array.isArray(entities), "engine must receive the thunk, not a ready list");
  assert.equal(sourceCalls, 0);
});

test("fallback chunks see names found before and after earlier fallbacks", async () => {
  let sourceCalls = 0;
  const source = async () => {
    sourceCalls += 1;
    return ["store-entity"];
  };
  const fallbackResolutions: string[][] = [];
  let chunkIndex = 0;
  const engine = {
    extract: async (
      _turns: BufferTurn[],
      entities?: string[] | (() => Promise<string[]>),
    ) => {
      chunkIndex += 1;
      if (chunkIndex === 1) {
        const found = emptyResult();
        found.entities = [{ name: "found-in-chunk-1", type: "project", facts: [] }];
        return found;
      }
      fallbackResolutions.push([
        // SAFETY: the chunked path hands every chunk the carry-forward the
        // same way the engine's gateway/direct prompt paths consume it.
        ...(await (entities as () => Promise<string[]>)()),
      ]);
      const found = emptyResult();
      if (chunkIndex === 2) {
        found.entities = [{ name: "found-in-chunk-2", type: "project", facts: [] }];
      }
      return found;
    },
  };
  const turns = [turn("a".repeat(60)), turn("b".repeat(60)), turn("c".repeat(60))];
  await extractChunkedExtraction(engine, chunkConfig, turns, source);
  assert.deepEqual(fallbackResolutions, [
    ["store-entity", "found-in-chunk-1"],
    ["store-entity", "found-in-chunk-1", "found-in-chunk-2"],
  ]);
  assert.equal(sourceCalls, 1);
});
