import assert from "node:assert/strict";
import test from "node:test";

import {
  compileEntityFacts,
  dedupeEntityTimelineFacts,
  escapeEntityTimelineMetadataValue,
  escapeEntityTimelineText,
  findEntityTimelineTokenEnd,
  isEntitySynthesisTimelinePromotionBullet,
  isManagedEntityTimelineSource,
  looksLikeEntityTimelineTimestamp,
  normalizeEntitySectionFact,
  normalizeStructuredSectionFacts,
  normalizeStructuredSectionFactsWithOrigins,
  parseEntityTimelineBullet,
  serializeEntityTimelineEntry,
  unescapeEntityTimelineMetadataValue,
  unescapeEntityTimelineText,
} from "./entity-timeline.js";

const FALLBACK = "2026-04-13T00:00:00.000Z";

test("a timestamp token accepts a date, a T separator, and a space separator", () => {
  assert.equal(looksLikeEntityTimelineTimestamp("2026-04-13"), true);
  assert.equal(looksLikeEntityTimelineTimestamp("2026-04-13T10:30:00.000Z"), true);
  assert.equal(looksLikeEntityTimelineTimestamp("2026-04-13 10:30"), true);
});

test("a timestamp token refuses an impossible date and a leading character", () => {
  assert.equal(looksLikeEntityTimelineTimestamp("2026-13-45"), false); // regex passes, Date.parse fails
  assert.equal(looksLikeEntityTimelineTimestamp("x2026-04-13"), false);
  assert.equal(looksLikeEntityTimelineTimestamp("20260413"), false);
  assert.equal(looksLikeEntityTimelineTimestamp(""), false);
});

test("the token end skips an escaped bracket and reports -1 without one", () => {
  assert.equal(findEntityTimelineTokenEnd("a\\]b]c"), 4);
  assert.equal(findEntityTimelineTokenEnd("]"), 0);
  assert.equal(findEntityTimelineTokenEnd("no close"), -1);
  assert.equal(findEntityTimelineTokenEnd("ends with a backslash \\"), -1);
  assert.equal(findEntityTimelineTokenEnd(""), -1);
});

test("metadata escaping round-trips brackets, backslashes, control characters, and emoji", () => {
  for (const value of ["a\\b", "a]b", "line\nbreak", "cr\rreturn", "tab\tstop", "\u0001bell", "emoji 🧠 plain"]) {
    assert.equal(unescapeEntityTimelineMetadataValue(escapeEntityTimelineMetadataValue(value)), value);
  }
  assert.equal(escapeEntityTimelineMetadataValue("a]b"), "a\\]b");
  assert.equal(escapeEntityTimelineMetadataValue("\u0001"), "\\u0001");
  assert.equal(escapeEntityTimelineMetadataValue("keep 🧠"), "keep 🧠"); // printable non-ASCII passes through
});

test("metadata unescaping keeps a lone trailing backslash and a malformed unicode escape readable", () => {
  assert.equal(unescapeEntityTimelineMetadataValue("ends \\"), "ends \\");
  assert.equal(unescapeEntityTimelineMetadataValue("\\u12g4"), "u12g4"); // bad hex: the backslash drops, the text stays
  assert.equal(unescapeEntityTimelineMetadataValue("plain"), "plain");
});

test("text escaping brackets only a leading origin or metadata marker, case-insensitively", () => {
  assert.equal(escapeEntityTimelineText("[remnic-origin=user hello"), "\\[remnic-origin=user hello");
  assert.equal(escapeEntityTimelineText("[REMNIC-META-V1] x"), "\\[REMNIC-META-V1] x");
  assert.equal(escapeEntityTimelineText("plain [remnic-origin= later"), "plain [remnic-origin= later");
  assert.equal(escapeEntityTimelineText("just text"), "just text");
});

test("text unescaping strips one escape and leaves a plain backslash alone", () => {
  assert.equal(unescapeEntityTimelineText("\\[remnic-origin=user hello"), "[remnic-origin=user hello");
  assert.equal(unescapeEntityTimelineText("\\\\[remnic-origin=x"), "\\[remnic-origin=x"); // one of two strips
  assert.equal(unescapeEntityTimelineText("no marker"), "no marker");
  assert.equal(unescapeEntityTimelineText(escapeEntityTimelineText("[remnic-meta-v1] x")), "[remnic-meta-v1] x");
});

test("a serialized entry with escaped metadata parses back to the same entry", () => {
  const entry = {
    timestamp: "2026-04-13T10:00:00.000Z",
    source: "manual",
    sessionKey: "sess\\a]b",
    principal: "multi\nline",
    origin: "extraction",
    text: "[remnic-origin=user escaped body]",
  };
  const serialized = serializeEntityTimelineEntry(entry);
  assert.ok(serialized.startsWith("- ["));
  const parsed = parseEntityTimelineBullet(serialized.slice(2), FALLBACK);
  assert.deepEqual(parsed, entry);
});

test("a plain bullet parses as text with the fallback timestamp", () => {
  assert.deepEqual(parseEntityTimelineBullet("plain note", FALLBACK), {
    timestamp: FALLBACK,
    text: "plain note",
  });
});

test("a bullet that is metadata only parses to null", () => {
  assert.equal(parseEntityTimelineBullet("[source=manual]", FALLBACK), null);
  assert.equal(parseEntityTimelineBullet("[2026-04-13T00:00:00.000Z]", FALLBACK), null);
});

test("an unmanaged single source token with plain text after it stays literal text", () => {
  // `custom-engine` is not a managed source and no metadata marker precedes it, so the
  // segment is prose that happens to look like a token, not metadata
  const parsed = parseEntityTimelineBullet("[source=custom-engine] wrote notes", FALLBACK);
  assert.equal(parsed?.source, undefined);
  assert.equal(parsed?.text, "[source=custom-engine] wrote notes");
});

test("a promotion bullet is one that opens with a timestamp token", () => {
  assert.equal(isEntitySynthesisTimelinePromotionBullet("[2026-04-13] [source=x] hi"), true);
  assert.equal(isEntitySynthesisTimelinePromotionBullet("[source=x] hi"), false);
  assert.equal(isEntitySynthesisTimelinePromotionBullet("[nope]"), false);
  assert.equal(isEntitySynthesisTimelinePromotionBullet("no bracket"), false);
  assert.equal(isEntitySynthesisTimelinePromotionBullet("[unterminated"), false);
});

test("managed sources are case-insensitive, trimmed, and closed over the known list", () => {
  assert.equal(isManagedEntityTimelineSource("  Manual "), true);
  assert.equal(isManagedEntityTimelineSource("UNKNOWN"), true);
  assert.equal(isManagedEntityTimelineSource("widget"), false);
  assert.equal(isManagedEntityTimelineSource(""), false);
});

test("fact dedupe trims, drops empties, keeps first order, and stays case-sensitive", () => {
  const timeline = [
    { timestamp: "t", text: "  alpha  " },
    { timestamp: "t", text: "alpha" },
    { timestamp: "t", text: "" },
    { timestamp: "t", text: "Alpha" },
    { timestamp: "t", text: "beta" },
  ];
  assert.deepEqual(dedupeEntityTimelineFacts(timeline), ["alpha", "Alpha", "beta"]);
});

test("section fact normalization collapses every whitespace run and dedupes after it", () => {
  assert.equal(normalizeEntitySectionFact("  a\n\tb  c "), "a b c");
  assert.deepEqual(normalizeStructuredSectionFacts(["a b", "a\nb", "  ", "c"]), ["a b", "c"]);
});

test("structured facts with origins keep per-fact origins and drop a conflicting duplicate's origin", () => {
  const result = normalizeStructuredSectionFactsWithOrigins(
    ["same text", "same text", "other"],
    ["review", "import", undefined],
    "extraction",
  );
  assert.deepEqual(result, { facts: ["same text", "other"], factOrigins: [undefined, "extraction"] });
});

test("structured facts without any origins carry no factOrigins field", () => {
  const result = normalizeStructuredSectionFactsWithOrigins(["a", "a"], undefined);
  assert.deepEqual(result, { facts: ["a"] });
  assert.ok(!("factOrigins" in result));
});

test("compiled facts run timeline first, then sections, deduped across both", () => {
  const facts = compileEntityFacts(
    [
      { timestamp: "t", text: "fact one" },
      { timestamp: "t", text: "   " },
      { timestamp: "t", text: "fact one" },
    ],
    [{ key: "facts", title: "Facts", facts: ["fact one", "  fact\ntwo  ", ""] }],
  );
  assert.deepEqual(facts, ["fact one", "fact two"]);
});
