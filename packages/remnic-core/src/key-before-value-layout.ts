/**
 * Key-before-value prompt-layout hygiene (Workbook #239; Meta BCA
 * arXiv:2612.22625v1).
 *
 * Standing memory recall lines are fact-shaped: an entity key names the
 * thing remembered, a value carries the fact. The BCA result this targets
 * shows retrieval accuracy depends on the key preceding its value in
 * context — value-before-key lines measurably degrade recall. This module
 * is the build-time check for that layout:
 *
 *  - `renderKeyBeforeValueLine` produces the canonical `- <key>: <value>`
 *    line (key strictly before value);
 *  - `lintKeyBeforeValueLayout` finds every rendered line that inverts the
 *    order (`value-before-key`), plus lines where a value stands without
 *    its key (`missing-key`) or a key without its value (`missing-value`);
 *  - `KeyBeforeValueLayoutError` is the refusal a host raises instead of
 *    injecting a degraded block — the same refusal contract as
 *    `StandingBlockVolatilityError`.
 *
 * Position checks are plain indexOf comparisons over line text; callers
 * pass entries whose key and value do not contain each other as
 * substrings (overlapping pairs are rejected up front, since their order
 * cannot be judged by position).
 *
 * Pure: no I/O, inputs never mutated.
 */

import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const KBV_LINE_PREFIX = "- ";

export interface KeyBeforeValueEntry {
  /** Stable id, used only for diagnostics — never rendered. */
  id?: string;
  /** Entity key that must precede the value in rendered recall text. */
  key: string;
  /** Recalled value for the key. */
  value: string;
}

export type KeyBeforeValueViolationKind = "value-before-key" | "missing-key" | "missing-value" | "absent";

export interface KeyBeforeValueViolation {
  kind: KeyBeforeValueViolationKind;
  /** The entry's key, echoed for the report. */
  key: string;
  /** The entry's value, echoed for the report. */
  value: string;
  entryId?: string;
  /** Index into the scanned lines for the offending line (-1 for absent). */
  lineIndex: number;
  line?: string;
}

export class KeyBeforeValueLayoutError extends Error {
  readonly violations: readonly KeyBeforeValueViolation[];

  constructor(violations: readonly KeyBeforeValueViolation[]) {
    super(
      `key-before-value layout refused: ${violations
        .map((v) => `${v.kind}:${JSON.stringify(v.entryId ?? v.key)}${v.line !== undefined ? ` (${v.line})` : ""}`)
        .join(", ")}`
    );
    this.name = "KeyBeforeValueLayoutError";
    this.violations = violations;
  }
}

/** Canonical standing-recall line: `- <key>: <value>` — key before value. */
export function renderKeyBeforeValueLine(entry: { key: string; value: string }): string {
  const checked = validateEntries([entry])[0];
  return `${KBV_LINE_PREFIX}${checked.key}: ${checked.value}`;
}

const EntrySchema = Type.Object({ id: Type.Optional(Type.String()), key: Type.String(), value: Type.String() });

function validateEntries(entries: readonly KeyBeforeValueEntry[]): KeyBeforeValueEntry[] {
  const out: KeyBeforeValueEntry[] = [];
  for (const [i, entry] of entries.entries()) {
    if (!Value.Check(EntrySchema, entry)) {
      throw new KeyBeforeValueLayoutError([
        {
          kind: "absent",
          key: "",
          value: "",
          entryId: undefined,
          lineIndex: -1,
          line: `entry ${i} is not an object`,
        },
      ]);
    }
    const key = entry.key.trim();
    const value = entry.value.trim();
    if (key.length === 0 || value.length === 0) {
      throw new KeyBeforeValueLayoutError([
        {
          kind: "absent",
          key,
          value,
          entryId: entry.id,
          lineIndex: -1,
          line: `entry ${i} requires non-empty key and value`,
        },
      ]);
    }
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new KeyBeforeValueLayoutError([{
        kind: "absent", key, value, entryId: entry.id, lineIndex: -1,
        line: `entry ${i} requires single-line key and value`,
      }]);
    }
    if (key.includes(value) || value.includes(key)) {
      throw new KeyBeforeValueLayoutError([
        {
          kind: "absent",
          key,
          value,
          entryId: entry.id,
          lineIndex: -1,
          line: "key and value must not contain each other; position cannot be judged",
        },
      ]);
    }
    out.push({ ...entry, key, value });
  }
  return out;
}

/**
 * Scan rendered recall lines and return every key-before-value violation.
 * For each entry, key/value placement is judged; a split fact reports both lines:
 *
 *  - key and value on the same line, value first → `value-before-key`;
 *  - a line carries the value but never the key → `missing-key`;
 *  - a line carries the key but never the value → `missing-value`;
 *  - key and value on separate lines → `missing-value` on the key line and `missing-key` on the value line;
 *  - neither appears anywhere → `absent`.
 *
 * An empty violation list means every rendered fact puts its entity key
 * before its value.
 */
export function lintKeyBeforeValueLayout(
  lines: readonly string[],
  entries: readonly KeyBeforeValueEntry[]
): KeyBeforeValueViolation[] {
  const checked = validateEntries(entries);
  const violations: KeyBeforeValueViolation[] = [];
  for (const entry of checked) {
    let sawKeyOnly: { index: number; line: string } | undefined;
    let sawValueOnly: { index: number; line: string } | undefined;
    let judged = false;
    for (const [index, line] of lines.entries()) {
      const content = line.startsWith(KBV_LINE_PREFIX) ? line.slice(KBV_LINE_PREFIX.length) : line;
      const ki = content.indexOf(entry.key);
      const vi = content.indexOf(entry.value);
      if (ki >= 0 && vi >= 0) {
        if (vi < ki) {
          violations.push({
            kind: "value-before-key",
            key: entry.key,
            value: entry.value,
            entryId: entry.id,
            lineIndex: index,
            line,
          });
        }
        judged = true;
        break;
      }
      if (ki >= 0 && sawKeyOnly === undefined) sawKeyOnly = { index, line };
      if (vi >= 0 && sawValueOnly === undefined) sawValueOnly = { index, line };
    }
    if (judged) continue;
    if (sawValueOnly !== undefined && sawKeyOnly === undefined) {
      violations.push({
        kind: "missing-key",
        key: entry.key,
        value: entry.value,
        entryId: entry.id,
        lineIndex: sawValueOnly.index,
        line: sawValueOnly.line,
      });
    } else if (sawKeyOnly !== undefined && sawValueOnly === undefined) {
      violations.push({
        kind: "missing-value",
        key: entry.key,
        value: entry.value,
        entryId: entry.id,
        lineIndex: sawKeyOnly.index,
        line: sawKeyOnly.line,
      });
    } else if (sawKeyOnly === undefined && sawValueOnly === undefined) {
      violations.push({
        kind: "absent",
        key: entry.key,
        value: entry.value,
        entryId: entry.id,
        lineIndex: -1,
      });
    } else if (sawKeyOnly !== undefined && sawValueOnly !== undefined) {
      // Key and value appear on different lines: the fact is split across
      // the surface, which neither order can satisfy — flag both halves.
      violations.push(
        {
          kind: "missing-value",
          key: entry.key,
          value: entry.value,
          entryId: entry.id,
          lineIndex: sawKeyOnly.index,
          line: sawKeyOnly.line,
        },
        {
          kind: "missing-key",
          key: entry.key,
          value: entry.value,
          entryId: entry.id,
          lineIndex: sawValueOnly.index,
          line: sawValueOnly.line,
        }
      );
    }
  }
  return violations;
}
