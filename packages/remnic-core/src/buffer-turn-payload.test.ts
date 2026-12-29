import assert from "node:assert/strict";
import test from "node:test";

import { SmartBuffer } from "./buffer.js";
import { bufferTurnDigest, copyBufferTurn, withoutRawPayload } from "./buffer-turn-helpers.js";
import type { BufferStorage } from "./buffer-persistence.js";
import type { CapturedFrom } from "./buffer-turn.js";
import { parseConfig } from "./config.js";
import { buildMergeFrontmatterUpdate } from "./dedup/merge-provenance.js";
import { buildFactProvenance, parseProvenanceSources, serializeProvenanceFields } from "./provenance.js";
import type { BufferState, BufferTurn, MemoryFrontmatter } from "./types.js";

/** A tool turn as the pi client sends it: little text, a large raw payload. */
function toolTurn(content: string): BufferTurn {
  return {
    role: "assistant",
    content,
    timestamp: "2026-12-23T00:00:00.000Z",
    sessionKey: "pi:s1",
    sourceConnector: "pi",
    sourceFormat: "pi",
    rawContent: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: "x".repeat(5_000) },
    parts: [{ kind: "text", payload: { text: "y".repeat(5_000) } }],
  };
}

class MemoryStorage implements BufferStorage {
  constructor(public saved: BufferState = { turns: [], lastExtractionAt: null, extractionCount: 0 }) {}

  async loadBuffer(): Promise<BufferState> {
    return structuredClone(this.saved);
  }

  async saveBuffer(state: BufferState): Promise<void> {
    this.saved = structuredClone(state);
  }
}

function newBuffer(storage: MemoryStorage, maxPendingChars?: number): SmartBuffer {
  return new SmartBuffer(parseConfig({ bufferSaveDebounceMs: 0 }), storage, null, { maxPendingChars });
}

function assertSlim(turn: BufferTurn | undefined, content: string): void {
  assert.ok(turn);
  assert.equal(turn.content, content);
  assert.equal(turn.sourceConnector, "pi");
  assert.deepEqual(turn.capturedFrom, { tool: "bash" });
  assert.equal(turn.rawContent, undefined);
  assert.equal(turn.parts, undefined);
}

test("the buffer keeps a turn's text and provenance, not its raw payload", async () => {
  const storage = new MemoryStorage();
  const buffer = newBuffer(storage);
  const single = toolTurn("ran the tests");
  const batched = toolTurn("fixed the bug");
  await buffer.addTurnWithOutcome("pi:s1", single);
  await buffer.addTurnsBounded([{ bufferKey: "pi:s1", turns: [batched] }]);

  const turns = storage.saved.entries?.["pi:s1"]?.turns ?? [];
  assert.equal(turns.length, 2);
  assertSlim(turns[0], "ran the tests");
  assertSlim(turns[1], "fixed the bug");
  // Ingestion archives the same objects to LCM after admission.
  assert.ok(single.rawContent && single.parts);
  assert.ok(batched.rawContent && batched.parts);
});

test("an exact-fit replay preserves extraction prefixes, every capture and the admission receipt", async () => {
  const storage = new MemoryStorage();
  const config = parseConfig({ bufferMaxSessions: 3, bufferMaxTurns: 2, triggerMode: "every_n" });
  const buffer = new SmartBuffer(config, storage);
  const turn = (content: string): BufferTurn => ({
    role: "user", content, timestamp: "2026-12-23T00:00:00.000Z", acceptedCapture: true,
  });
  const batch = [
    { bufferKey: "a", turns: [turn("one")] },
    { bufferKey: "b", turns: [turn("two")] },
    { bufferKey: "a", turns: [turn("three"), turn("four")] },
  ];
  const results = await buffer.addTurnsBoundedForObserveReplay(batch, "receipt");
  assert.ok(Array.isArray(results));
  assert.deepEqual(results.map(({ outcome }) => outcome.extractionTurns?.map(t => t.content)),
    [undefined, undefined, ["one", "three"], ["one", "three", "four"]]);
  await buffer.flushPendingSave();
  const restored = new SmartBuffer(config, storage);
  assert.equal(await restored.addTurnsBoundedForObserveReplay(batch, "receipt"), "duplicate");
  assert.equal(await restored.addTurnsBounded([{ bufferKey: "c", turns: [turn("five")] }]), null);
  assert.deepEqual(restored.getTurns("a"), [turn("one"), turn("three"), turn("four")]);
  assert.deepEqual(restored.getTurns("b"), [turn("two")]);
});

test("a raw payload does not use up the pending-size limit", async () => {
  const buffer = newBuffer(new MemoryStorage(), 100);
  await buffer.addTurnWithOutcome("pi:s1", toolTurn("short text"));
  const outcome = await buffer.addTurnsBounded([{ bufferKey: "pi:s1", turns: [toolTurn("more text")] }]);
  assert.notEqual(outcome, null);
});

test("turns saved before this change lose the payload on load and keep their digest", async () => {
  const old = toolTurn("saved by an older version");
  const retained = toolTurn("kept as context");
  const storage = new MemoryStorage({
    turns: [],
    lastExtractionAt: null,
    extractionCount: 0,
    entries: { "pi:s1": { turns: [old], retainedTurns: [retained], lastExtractionAt: null, extractionCount: 0 } },
  });
  const buffer = newBuffer(storage, 200);
  // Admitted only if the old turns no longer count at full size.
  await buffer.addTurnWithOutcome("pi:s1", toolTurn("new text"));

  const entry = storage.saved.entries?.["pi:s1"];
  assertSlim(entry?.turns[0], "saved by an older version");
  assertSlim(entry?.retainedTurns?.[0], "kept as context");
  // The session log proves its stored prefix by this digest.
  assert.equal(bufferTurnDigest(entry!.turns[0]!), bufferTurnDigest(old));
});

test("a turn keeps the model that wrote it, and ignores malformed names", () => {
  const reply = (raw: BufferTurn["rawContent"]): BufferTurn => ({ ...toolTurn("a reply"), rawContent: raw });
  assert.deepEqual(
    withoutRawPayload(reply({ role: "assistant", provider: "anthropic", model: "claude-opus-5-6" })).capturedFrom,
    { model: "anthropic/claude-opus-5-6" },
  );
  assert.deepEqual(withoutRawPayload(reply({ role: "assistant", model: "gpt-6.3-astra" })).capturedFrom, {
    model: "gpt-6.3-astra",
  });
  for (const raw of [undefined, null, "text", [], {}, { model: 7 }, { model: "a\nb" }, { model: "m".repeat(300) }]) {
    assert.equal(withoutRawPayload(reply(raw)).capturedFrom, undefined);
  }
  const slim = withoutRawPayload(toolTurn("x"));
  assert.deepEqual(copyBufferTurn(withoutRawPayload(slim)).capturedFrom, { tool: "bash" });
});

test("a stored source names the model or the tool its quote came from", () => {
  const turns = [
    { content: "The build passed.", sessionKey: "pi:s1", timestamp: "2026-12-23T00:00:00Z", capturedFrom: { tool: "bash" } },
    { content: "I fixed the parser.", sessionKey: "pi:s1", timestamp: "2026-12-23T00:00:01Z", capturedFrom: { model: "zai/glm-5.4" } },
  ];
  const config = parseConfig({}).provenance;
  const fromTool = buildFactProvenance("The build passed.", turns, config).sources;
  const fromModel = buildFactProvenance("I fixed the parser.", turns, config).sources;
  assert.equal(fromTool?.[0]?.tool, "bash");
  assert.equal(fromModel?.[0]?.model, "zai/glm-5.4");

  // Both survive a write, a read and a merge.
  const lines: string[] = [];
  // SAFETY: the serializer reads only `sources` and `provenance`.
  const frontmatter = { sources: [...fromTool!, ...fromModel!], provenance: "verified" } as MemoryFrontmatter;
  serializeProvenanceFields(frontmatter, lines);
  const read = parseProvenanceSources(lines[0]!.slice("sources: ".length))!;
  const merged = buildMergeFrontmatterUpdate({ incomingSources: read, nowIso: "2026-12-23T00:00:02Z" }).sources;
  assert.deepEqual(merged.map(({ model, tool }) => ({ model, tool })), [
    { model: undefined, tool: "bash" },
    { model: "zai/glm-5.4", tool: undefined },
  ]);
});

test("a label never costs or changes the evidence it describes", () => {
  const config = parseConfig({}).provenance;
  const at = (capturedFrom: BufferTurn["capturedFrom"], timestamp = "2026-12-23T00:00:00Z") =>
    buildFactProvenance("I fixed it.", [{ content: "I fixed it.", sessionKey: "pi:s1", timestamp, capturedFrom }], config);

  // An empty label is dropped alone; the source stays verified through a write and a read.
  const empty = at({ model: "" });
  const lines: string[] = [];
  // SAFETY: the serializer reads only `sources` and `provenance`.
  serializeProvenanceFields({ sources: [{ ...empty.sources![0]!, model: "" }], provenance: "verified" } as MemoryFrontmatter, lines);
  assert.ok(lines.includes("provenance: verified"));
  assert.equal(empty.sources?.[0]?.model, undefined);

  // Only the two labels are copied, so extra keys from a saved turn cannot replace checked fields.
  // SAFETY: a turn read back from disk may hold keys the type does not list.
  const extra = at({ model: "zai/glm-5.4", quote: "forged", sessionKey: "forged" } as BufferTurn["capturedFrom"]);
  assert.equal(extra.sources?.[0]?.quote, "I fixed it.");
  assert.equal(extra.sources?.[0]?.sessionKey, "pi:s1");

  // A located quote keeps its label when the turn's timestamp is unusable.
  const undated = at({ model: "zai/glm-5.4" }, "not a date");
  assert.equal(undated.provenance, "unverified");
  assert.equal(undated.sources?.[0]?.model, "zai/glm-5.4");
});

test("merging the same source fills in a missing label and keeps an existing one", () => {
  const source = { sessionKey: "pi:s1", observedAt: "2026-12-23T00:00:00Z", quote: "I fixed it." };
  const merge = (target: CapturedFrom, incoming: CapturedFrom) =>
    buildMergeFrontmatterUpdate({
      targetSources: [{ ...source, ...target }],
      incomingSources: [{ ...source, ...incoming }],
      nowIso: "2026-12-23T00:00:02Z",
    }).sources;
  assert.deepEqual(merge({}, { model: "zai/glm-5.4" }), [{ ...source, model: "zai/glm-5.4" }]);
  assert.deepEqual(merge({ tool: "bash" }, { model: "zai/glm-5.4" }), [{ ...source, tool: "bash" }]);
});
