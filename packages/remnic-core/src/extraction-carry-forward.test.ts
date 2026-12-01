import assert from "node:assert/strict";
import test from "node:test";

import {
  buildExtractionInstructions,
  KNOWN_ENTITIES_PROMPT_BUDGET_CHARS,
  selectKnownEntitiesForPrompt,
} from "./extraction-prompt.js";
import { memoizeExistingEntities } from "./extraction.js";
import { extractChunkedExtraction } from "./orchestration/extraction-run-helpers.js";
import type { BufferTurn, ExtractionResult } from "./types.js";

const emptyResult = (): ExtractionResult => ({
  facts: [],
  profileUpdates: [],
  entities: [],
  questions: [],
});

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
  const prompt = buildExtractionInstructions({}, entities, false, "unrelated conversation");
  assert.ok(prompt.length < 20000);
  assert.match(prompt, /KNOWN ENTITIES/);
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
  const config = { extractionPromptMaxChars: 50 };
  const turns = [turn("a".repeat(60)), turn("b".repeat(60))];
  await extractChunkedExtraction(engine, config, turns, source);
  assert.equal(seen.length, 2);
  for (const entities of seen) assert.equal(typeof entities, "function");
  assert.equal(sourceCalls, 0);
});

test("a fallback chunk resolves base names plus names found by earlier chunks", async () => {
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
        found.entities = [{ name: "found-in-chunk-1", type: "project" }];
        return found;
      }
      fallbackResolutions.push([...(await (entities as () => Promise<string[]>)())]);
      return emptyResult();
    },
  };
  const config = { extractionPromptMaxChars: 50 };
  const turns = [turn("a".repeat(60)), turn("b".repeat(60))];
  await extractChunkedExtraction(engine, config, turns, source);
  assert.deepEqual(fallbackResolutions, [["store-entity", "found-in-chunk-1"]]);
  assert.equal(sourceCalls, 1);
});
