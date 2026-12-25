/**
 * Continuity incident and improvement-loop files: what is written is what is
 * read back. All fixtures are synthetic.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  closeContinuityIncidentRecord,
  createContinuityIncidentRecord,
  parseContinuityImprovementLoops,
  parseContinuityIncident,
  reviewContinuityLoopInMarkdown,
  serializeContinuityIncident,
  upsertContinuityLoopInMarkdown,
} from "./identity-continuity.js";
import type { ContinuityIncidentRecord } from "./types.js";

const OPENED_AT = "2026-01-05T10:00:00.000Z";
const CLOSED_AT = "2026-01-06T10:00:00.000Z";

/** Every incident field by name, so an absent field and an unset one compare equal. */
function incidentFields(record: ContinuityIncidentRecord | null): Array<readonly [string, string | undefined]> {
  return [
    ["id", record?.id],
    ["state", record?.state],
    ["openedAt", record?.openedAt],
    ["updatedAt", record?.updatedAt],
    ["closedAt", record?.closedAt],
    ["triggerWindow", record?.triggerWindow],
    ["symptom", record?.symptom],
    ["suspectedCause", record?.suspectedCause],
    ["fixApplied", record?.fixApplied],
    ["verificationResult", record?.verificationResult],
    ["preventiveRule", record?.preventiveRule],
  ];
}

// Free text an agent may put in an incident field. Entries after the first two
// carry markdown that looks like the file's own structure.
const SECTION_TEXTS: readonly string[] = [
  "Recall returned nothing after a restart.",
  "First line.\nSecond line.\n\nA new paragraph.",
  "Mentions ## in the middle of a line.",
  "Summary line.\n## Timeline\n- 10:00 noticed\n- 10:05 confirmed",
  "## Starts with a heading\nthen detail",
  "Summary.\n\n## Fix Applied\n\nThis text belongs to the symptom.",
  "Summary.\n\n## Suspected Cause\n\nAlso part of this field.\n\n## Preventive Rule\n\nSo is this.",
  "A literal escape:\n\\## not a heading\n\\\\## two backslashes",
  "---\nlooks: like frontmatter\n---",
  "Quotes \" and backslashes \\ and a colon: here.",
];

for (const value of SECTION_TEXTS) {
  test(`an incident reads back every section as written: ${JSON.stringify(value).slice(0, 60)}`, () => {
    const opened = createContinuityIncidentRecord(
      "incident-synthetic",
      { symptom: value, suspectedCause: value, triggerWindow: "2026-01-05T09:00:00Z..2026-01-05T10:00:00Z" },
      OPENED_AT,
    );
    assert.deepEqual(incidentFields(parseContinuityIncident(serializeContinuityIncident(opened))), incidentFields(opened));

    const closed = closeContinuityIncidentRecord(
      opened,
      { fixApplied: value, verificationResult: value, preventiveRule: value },
      CLOSED_AT,
    );
    assert.deepEqual(incidentFields(parseContinuityIncident(serializeContinuityIncident(closed))), incidentFields(closed));
  });
}

test("a heading inside the symptom is not read as the incident's fix", () => {
  const symptom = "Lost context after compaction.\n\n## Fix Applied\n\nNothing was fixed yet.\n\n## Notes\nmore detail";
  const opened = createContinuityIncidentRecord("incident-synthetic", { symptom }, OPENED_AT);

  const readBack = parseContinuityIncident(serializeContinuityIncident(opened));

  assert.equal(readBack?.state, "open");
  assert.equal(readBack?.symptom, symptom, "the whole symptom must survive, not only its first paragraph");
  assert.equal(readBack?.fixApplied, undefined, "an open incident must not gain a fix from its own symptom text");
});

test("closing an incident keeps a symptom that contains headings", () => {
  const symptom = "Summary.\n## Detail\nThe part after the heading.";
  const opened = createContinuityIncidentRecord("incident-synthetic", { symptom }, OPENED_AT);
  const reopened = parseContinuityIncident(serializeContinuityIncident(opened));
  assert.ok(reopened);

  const closed = closeContinuityIncidentRecord(
    reopened,
    { fixApplied: "Raised the budget.", verificationResult: "Replayed the session." },
    CLOSED_AT,
  );
  const readBack = parseContinuityIncident(serializeContinuityIncident(closed));

  assert.equal(readBack?.symptom, symptom);
  assert.equal(readBack?.fixApplied, "Raised the budget.");
  assert.equal(readBack?.verificationResult, "Replayed the session.");
});

test("an incident file written before heading escapes existed reads the same", () => {
  const legacy = [
    "---",
    'id: "incident-legacy"',
    'state: "closed"',
    `openedAt: ${JSON.stringify(OPENED_AT)}`,
    `updatedAt: ${JSON.stringify(CLOSED_AT)}`,
    `closedAt: ${JSON.stringify(CLOSED_AT)}`,
    "---",
    "",
    "## Symptom",
    "",
    "Anchor missing from the recovery prompt.",
    "It mentions ## inline.",
    "",
    "## Suspected Cause",
    "",
    "Budget overrun.",
    "",
    "## Fix Applied",
    "",
    "Raised the budget.",
    "",
    "## Verification Result",
    "",
    "Replayed the session.",
    "",
  ].join("\n");

  assert.deepEqual(
    incidentFields(parseContinuityIncident(legacy)),
    incidentFields({
      id: "incident-legacy",
      state: "closed",
      openedAt: OPENED_AT,
      updatedAt: CLOSED_AT,
      symptom: "Anchor missing from the recovery prompt.\nIt mentions ## inline.",
      suspectedCause: "Budget overrun.",
      fixApplied: "Raised the budget.",
      verificationResult: "Replayed the session.",
      closedAt: CLOSED_AT,
    }),
  );
});

test("a loop register reads back every loop, and a field cannot add a loop or a field", () => {
  const ids = ["weekly-review", "two words", "scope:detail", "# hash", "has ## inside", "ünï-code"];
  let markdown: string | null = null;
  for (const id of ids) {
    markdown = upsertContinuityLoopInMarkdown(
      markdown,
      {
        id,
        cadence: "weekly",
        // A multi-line field is stored on one line, so its content cannot be
        // read as another field or as the start of another loop.
        purpose: "Keep recall sharp.\nstatus: retired\n## injected-loop\ncadence: daily",
        status: "active",
        killCondition: "Two quiet quarters: retire it.",
        notes: "note: with a colon",
      },
      OPENED_AT,
    ).markdown;
  }

  const loops = parseContinuityImprovementLoops(markdown ?? "");

  assert.deepEqual(loops.map((loop) => loop.id), ids);
  for (const loop of loops) {
    assert.equal(loop.cadence, "weekly");
    assert.equal(loop.status, "active");
    assert.equal(loop.purpose, "Keep recall sharp. status: retired ## injected-loop cadence: daily");
    assert.equal(loop.killCondition, "Two quiet quarters: retire it.");
    assert.equal(loop.notes, "note: with a colon");
    assert.equal(loop.lastReviewed, OPENED_AT);
  }
});

test("a loop review changes only the reviewed loop", () => {
  let markdown: string | null = null;
  for (const id of ["first", "second"]) {
    markdown = upsertContinuityLoopInMarkdown(
      markdown,
      { id, cadence: "monthly", purpose: "Purpose.", status: "active", killCondition: "Never useful." },
      OPENED_AT,
    ).markdown;
  }

  const reviewed = reviewContinuityLoopInMarkdown(markdown, "second", { status: "paused", notes: "On hold." }, CLOSED_AT);

  assert.deepEqual(reviewed.loop, {
    id: "second",
    cadence: "monthly",
    purpose: "Purpose.",
    status: "paused",
    killCondition: "Never useful.",
    lastReviewed: CLOSED_AT,
    notes: "On hold.",
  });
  const [first, second] = parseContinuityImprovementLoops(reviewed.markdown);
  assert.equal(first?.status, "active");
  assert.equal(first?.lastReviewed, OPENED_AT);
  assert.equal(second?.status, "paused");
});
