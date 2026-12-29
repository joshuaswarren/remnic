/**
 * key-before-value-layout.test.ts — Workbook #239 hygiene check.
 *
 * Pins the layout contract: the canonical line puts the entity key before
 * its value; the lint catches inverted lines, key-less values, value-less
 * keys, and absent facts; the refusal error enumerates every violation.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  type KeyBeforeValueEntry,
  KeyBeforeValueLayoutError,
  lintKeyBeforeValueLayout,
  renderKeyBeforeValueLine,
} from "./key-before-value-layout.js";

test("renderKeyBeforeValueLine emits the canonical '- key: value' line", () => {
  assert.equal(renderKeyBeforeValueLine({ key: "deploy-pin", value: "773419" }), "- deploy-pin: 773419");
  const key = "agent-7";
  const value = "048291";
  const line = renderKeyBeforeValueLine({ key, value });
  assert.ok(line.indexOf(key) < line.indexOf(value));
});

test("lint passes when every line puts the key before its value", () => {
  const lines = [
    "## Standing Memory (Remnic)",
    "",
    "- deploy-pin: 773419",
    "- The verification code for agent-7 is 048291.",
    "",
    "Use this standing index for orientation.",
  ];
  const entries: KeyBeforeValueEntry[] = [
    { id: "m1", key: "deploy-pin", value: "773419" },
    { id: "m2", key: "agent-7", value: "048291" },
  ];
  assert.deepEqual(lintKeyBeforeValueLayout(lines, entries), []);
});

test("lint flags a value-before-key line", () => {
  const lines = ["- 048291 is the verification code for agent-7.", "- deploy-pin: 773419"];
  const entries = [
    { id: "m2", key: "agent-7", value: "048291" },
    { id: "m1", key: "deploy-pin", value: "773419" },
  ];
  const violations = lintKeyBeforeValueLayout(lines, entries);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, "value-before-key");
  assert.equal(violations[0].entryId, "m2");
  assert.equal(violations[0].lineIndex, 0);
});

test("lint flags a value that stands without its key", () => {
  const lines = ["- token reset: 118822"];
  const entries = [{ key: "agent-7", value: "048291" }];
  const violations = lintKeyBeforeValueLayout(lines, entries);
  assert.deepEqual(
    violations.map((v) => v.kind),
    ["absent"]
  );

  const split = ["- 048291", "- agent-7"];
  const splitViolations = lintKeyBeforeValueLayout(split, entries);
  assert.deepEqual(splitViolations.map(({ kind, lineIndex, line }) => ({ kind, lineIndex, line })), [
    { kind: "missing-key", lineIndex: 0, line: "- 048291" },
    { kind: "missing-value", lineIndex: 1, line: "- agent-7" },
  ]);
});

test("lint flags a key that stands without its value", () => {
  const lines = ["- agent-7 roster"];
  const violations = lintKeyBeforeValueLayout(lines, [{ key: "agent-7", value: "048291" }]);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].kind, "missing-value");
  assert.equal(violations[0].lineIndex, 0);
});

test("error enumerates every violation and carries them for the host log", () => {
  const violations = lintKeyBeforeValueLayout(
    ["- 9: b", "- c"],
    [
      { key: "b", value: "9" },
      { key: "c", value: "42" },
    ]
  );
  assert.equal(violations.length, 2);
  const err = new KeyBeforeValueLayoutError(violations);
  assert.match(err.message, /value-before-key/);
  assert.match(err.message, /missing-value/);
  assert.equal(err.violations.length, 2);
});

test("lint ignores the structural bullet when a value is a hyphen", () => {
  const entry = { key: "region", value: "-" };
  assert.deepEqual(lintKeyBeforeValueLayout([renderKeyBeforeValueLine(entry)], [entry]), []);
  assert.equal(lintKeyBeforeValueLayout(["- - is region"], [entry])[0].kind, "value-before-key");
});

test("render and lint reject embedded line breaks", () => {
  assert.throws(() => renderKeyBeforeValueLine({ key: "region", value: "blue\nnorth" }), /single-line/);
  assert.throws(() => lintKeyBeforeValueLayout([], [{ key: "region", value: "blue\r\nnorth" }]), /single-line/);
});

test("lint checks every matching occurrence, including after a valid line", () => {
  const violations = lintKeyBeforeValueLayout(
    ["- region: blue", "- blue is region", "- region", "- blue"],
    [{ key: "region", value: "blue" }],
  );
  assert.deepEqual(violations.map(({ kind, lineIndex }) => ({ kind, lineIndex })), [
    { kind: "value-before-key", lineIndex: 1 },
    { kind: "missing-value", lineIndex: 2 },
    { kind: "missing-key", lineIndex: 3 },
  ]);
});

test("lint orders line diagnostics globally and absent entries last in caller order", () => {
  const entries = [{ key: "count", value: "42" }, { key: "region", value: "blue" }];
  const violations = lintKeyBeforeValueLayout(["- blue is region", "- 42 is count"], entries);
  assert.deepEqual(violations.map((violation) => violation.lineIndex), [0, 1]);
  const absent = lintKeyBeforeValueLayout([], [{ ...entries[0], id: "first" }, { ...entries[1], id: "second" }]);
  assert.deepEqual(absent.map((violation) => violation.entryId), ["first", "second"]);
});

test("lint rejects entries whose key and value overlap as substrings", () => {
  assert.throws(
    () => lintKeyBeforeValueLayout(["- a: ab"], [{ key: "a", value: "ab" }]),
    (error) => error instanceof KeyBeforeValueLayoutError && /must not contain each other/.test(error.message)
  );
});
