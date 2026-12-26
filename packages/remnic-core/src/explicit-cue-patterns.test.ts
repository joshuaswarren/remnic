import assert from "node:assert/strict";
import test from "node:test";
import {
  type ParsedTrajectoryLabel,
  hasReferenceLabelPrefix,
  matchesAnyMetName,
  metNamePattern,
  parseTrajectoryLabelPrefix,
} from "./explicit-cue-patterns.js";

function legacyEscapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function legacyParseNonNegativeIntegerToken(token: string): number | undefined {
  if (token.length === 0) return undefined;
  let value = 0;
  for (const char of token) {
    const code = char.charCodeAt(0);
    if (code < 48 || code > 57) return undefined;
    value = value * 10 + (code - 48);
  }
  return value;
}

function legacyParseTrajectoryLabel(
  content: string,
  label: "Action" | "Observation"
): ParsedTrajectoryLabel | undefined {
  const match = new RegExp(`^\\s*\\[\\s*${label}\\s+(\\d+)\\s*\\]\\s*(?::\\s*)?([\\s\\S]*)$`, "i").exec(content);
  if (!match) return undefined;
  const step = legacyParseNonNegativeIntegerToken(match[1] ?? "");
  if (step === undefined) return undefined;
  return { step, value: (match[2] ?? "").trim() };
}

function legacyHasReferenceLabel(content: string, label: "Action" | "Observation", referenceNumber: number): boolean {
  const escapedNumber = legacyEscapeRegExp(String(referenceNumber));
  return new RegExp(`^\\s*\\[\\s*${label}\\s+${escapedNumber}\\s*\\]\\s*(?::\\s*)?`, "i").test(content);
}

test("parseTrajectoryLabelPrefix preserves unrestricted whitespace and matches legacy regex", () => {
  const cases = [
    "[Action 1] open door",
    "[Action 1]: open door",
    `[${" ".repeat(9)}Action 1] open door`,
    `[Action 1]${" ".repeat(9)}: open door`,
    `${" ".repeat(100)}[Action 12]${" ".repeat(20)}:${" ".repeat(15)}open door`,
    `[${" ".repeat(16)}Observation${" ".repeat(16)}42${" ".repeat(16)}]${" ".repeat(16)}:${" ".repeat(16)}saw wall`,
    "  [aCtIoN 0]  move north  ",
    "[OBSERVATION 7]:: keep second colon",
    "[Action 9] : ",
    "[Action 9]",
    "[Action 3]: line 1\n  line 2 \n",
    "\u3000\t\n[\u00a0Action\t\u00a05\r\n]\u2003:\ufeff  trimmed\u2028",
    "[Action1] missing separator",
    "[Action -1] negative",
    "[Action ] missing digits",
    "[Action 1 missing close",
    "[Ob\u017fervation 1] long s does not match non-unicode /i",
    "prefix [Action 1] not at start",
    "",
  ];

  for (const content of cases) {
    for (const label of ["Action", "Observation"] as const) {
      assert.deepEqual(
        parseTrajectoryLabelPrefix(content, label),
        legacyParseTrajectoryLabel(content, label),
        `mismatch for label=${label} content=${JSON.stringify(content)}`
      );
    }
  }

  // Explicit assertions for the regression cases reported in review.
  assert.deepEqual(parseTrajectoryLabelPrefix(`[${" ".repeat(9)}Action 1] open door`, "Action"), {
    step: 1,
    value: "open door",
  });
  assert.deepEqual(parseTrajectoryLabelPrefix(`[Action 1]${" ".repeat(9)}: open door`, "Action"), {
    step: 1,
    value: "open door",
  });
});

test("parseTrajectoryLabelPrefix whitespace class matches JS RegExp \\s across all UTF-16 code units", () => {
  const wsRegex = /^\s$/;
  for (let code = 0; code <= 0xffff; code += 1) {
    const ch = String.fromCharCode(code);
    const sample = `[${ch}Action 1] ok`;
    const actual = parseTrajectoryLabelPrefix(sample, "Action");
    if (wsRegex.test(ch)) {
      assert.deepEqual(actual, { step: 1, value: "ok" }, `expected whitespace match for 0x${code.toString(16)}`);
    } else {
      assert.equal(actual, undefined, `expected non-whitespace reject for 0x${code.toString(16)}`);
    }
  }
});

test("hasReferenceLabelPrefix matches legacy regex across whitespace and number edge cases", () => {
  const cases = [
    "[Action 1] open door",
    `[${" ".repeat(12)}Action${" ".repeat(12)}1${" ".repeat(12)}]${" ".repeat(12)}: open door`,
    "[Action 01] leading zero",
    "[Action 10] suffix digit",
    "[Observation 3]: saw wall",
    "[OBSERVATION -1] negative",
    "[Action 1.5] fractional",
    "[Action nan] lowercase nan",
    "[Action 1E+21] scientific",
    "[Action 1",
    "text [Action 1]",
    "",
  ];
  const refs = [0, 1, 3, 10, -1, 1.5, Number.NaN, 1e21];

  for (const content of cases) {
    for (const label of ["Action", "Observation"] as const) {
      for (const ref of refs) {
        assert.equal(
          hasReferenceLabelPrefix(content, label, ref),
          legacyHasReferenceLabel(content, label, ref),
          `mismatch for label=${label} ref=${ref} content=${JSON.stringify(content)}`
        );
      }
    }
  }
});

test("metNamePattern and matchesAnyMetName preserve regex semantics and bounded cache rollover", () => {
  const names = ["Alice Example", "Bob Tester", "Carol (QA)"];
  const contents = [
    "I met Alice Example at the standup",
    "Met bob tester yesterday",
    "We met carol (qa) after lunch",
    "The helmet bob tester wore was blue",
    "ordinary line without keyword",
  ];

  for (const content of contents) {
    const normalized = content.toLowerCase();
    const expected = names.some((name) =>
      new RegExp(`\\b(?:i\\s+)?met\\s+${legacyEscapeRegExp(name.toLowerCase())}\\b`).test(normalized)
    );
    assert.equal(matchesAnyMetName(normalized, names), expected, `mismatch for ${JSON.stringify(content)}`);
  }

  // Exercise cache eviction above 512 entries.
  for (let i = 0; i < 600; i += 1) {
    const name = `person_${i}`;
    assert.equal(metNamePattern(name).test(`i met ${name} today`), true);
  }
  assert.equal(metNamePattern("person_0").test("i met person_0 today"), true);
});
