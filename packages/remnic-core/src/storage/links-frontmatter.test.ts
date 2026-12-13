import assert from "node:assert/strict";
import test from "node:test";

import { parseFrontmatterLinks } from "./links-frontmatter.js";

function jsonReason(raw: string): string {
  // SAFETY: raw is the body of a JSON string literal, so parsing it inside quotes yields a string.
  return JSON.parse(`"${raw}"`) as string;
}

test("parseFrontmatterLinks returns undefined when the block has no links key", () => {
  assert.equal(parseFrontmatterLinks("id: fact-1\ncategory: fact", jsonReason), undefined);
});

test("parseFrontmatterLinks reads the block storage writes and stops at the next top-level key", () => {
  const reason = 'said "yes" at C:\\work';
  const fmBlock = [
    "id: fact-1",
    "links:",
    "  - targetId: fact-2",
    "    linkType: supports",
    "    strength: 0.75",
    `    reason: ${JSON.stringify(reason)}`,
    "  - targetId: fact-3",
    "    linkType: contradicts",
    "    strength: 1",
    "category: fact",
    "meta:",
    "    strength: 0.1",
  ].join("\n");

  assert.deepEqual(parseFrontmatterLinks(fmBlock, jsonReason), [
    { targetId: "fact-2", linkType: "supports", strength: 0.75, reason },
    { targetId: "fact-3", linkType: "contradicts", strength: 1, reason: undefined },
  ]);
});

test("parseFrontmatterLinks decodes only double-quoted reasons", () => {
  const seen: string[] = [];
  const parseReason = (raw: string): string => {
    seen.push(raw);
    return raw.toUpperCase();
  };
  const fmBlock = [
    "links:",
    "  - targetId: a",
    "    linkType: related",
    "    strength: 0.5",
    '    reason: "quoted"',
    "  - targetId: b",
    "    linkType: related",
    "    strength: 0.5",
    "    reason: plain: text",
  ].join("\n");

  const links = parseFrontmatterLinks(fmBlock, parseReason);

  assert.deepEqual(seen, ["quoted"]);
  assert.deepEqual(
    links?.map((link) => link.reason),
    ["QUOTED", "plain: text"]
  );
});

test("parseFrontmatterLinks accepts fields in any order within an item", () => {
  const fmBlock = ["links:", "  - strength: 0.2", "    linkType: follows", "    targetId: fact-9"].join("\n");

  assert.deepEqual(parseFrontmatterLinks(fmBlock, jsonReason), [
    { targetId: "fact-9", linkType: "follows", strength: 0.2, reason: undefined },
  ]);
});

test("parseFrontmatterLinks drops each invalid item alone and keeps the 0 and 1 strength bounds", () => {
  const item = (targetId: string, linkType: string, strength: string): string[] => {
    const lines = [`  - linkType: ${linkType}`];
    if (targetId) lines.push(`    targetId: ${targetId}`);
    if (strength) lines.push(`    strength: ${strength}`);
    return lines;
  };
  const fmBlock = [
    "links:",
    ...item("", "related", "0.5"),
    ...item("unknown-type", "duplicates", "0.5"),
    ...item("too-strong", "related", "1.5"),
    ...item("negative", "related", "-0.1"),
    ...item("not-a-number", "related", "high"),
    ...item("no-strength", "related", ""),
    ...item("floor", "references", "0"),
    ...item("ceiling", "references", "1"),
  ].join("\n");

  assert.deepEqual(
    parseFrontmatterLinks(fmBlock, jsonReason)?.map((link) => [link.targetId, link.strength]),
    [
      ["floor", 0],
      ["ceiling", 1],
    ]
  );
});

test("parseFrontmatterLinks returns undefined when every item is invalid", () => {
  const fmBlock = ["links:", "  - targetId: a", "    linkType: related", "    strength: 2"].join("\n");

  assert.equal(parseFrontmatterLinks(fmBlock, jsonReason), undefined);
});

test("parseFrontmatterLinks ignores lines deeper than the item's key column", () => {
  const fmBlock = [
    "links:",
    "  # a comment line",
    "",
    "  - targetId: fact-2",
    "    linkType: related",
    "    strength: 0.4",
    "    note: |",
    "      targetId: injected",
    "      strength: 0.9",
    "      - targetId: nested-item",
    "        linkType: supports",
    "        strength: 0.9",
  ].join("\n");

  assert.deepEqual(parseFrontmatterLinks(fmBlock, jsonReason), [
    { targetId: "fact-2", linkType: "related", strength: 0.4, reason: undefined },
  ]);
});
