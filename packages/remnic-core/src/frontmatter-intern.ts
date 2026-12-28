/**
 * Frontmatter string interning for the corpus read path.
 *
 * Enum-like frontmatter values (category/type/source/status/tiers/…) repeat
 * across nearly every record — a 300k-record store otherwise holds its own
 * copy of the same handful of strings per record. parseFrontmatter hands every
 * record freshly sliced strings, so the intern happens at parse time: each
 * record stores the single shared instance for the value it parsed.
 *
 * The table is bounded per key and never evicts: eviction would silently split
 * instances again, and high-cardinality keys simply stop admitting new values
 * (existing entries stay shared). Unique-ish keys (id, created, tags, entityRef,
 * timestamps) are deliberately absent so the table cannot grow with the corpus.
 */

import type { MemoryFrontmatter } from "./types.js";

const INTERN_LIMIT_PER_KEY = 512;

const INTERN_KEYS = [
  "category",
  "type",
  "source",
  "status",
  "subject",
  "confidenceTier",
  "language",
  "artifactType",
  "memoryKind",
  "supersessionCause",
  "tombstoneBlockTier",
  "eventTimeSource",
] as const;

/**
 * Every internable key is a string-or-undefined enum-like field of
 * MemoryFrontmatter. Mapping the list to its value contract makes a
 * non-string key added to the list fail the assignment below at compile time.
 */
type InternableValues = { [K in (typeof INTERN_KEYS)[number]]?: string | undefined };

const internedByKey = new Map<string, Map<string, string>>();

/** The canonical shared instance for `value` under `key`, interning it if there is room. */
export function internFrontmatterValue(key: string, value: string): string {
  let table = internedByKey.get(key);
  if (!table) {
    table = new Map();
    internedByKey.set(key, table);
  }
  const shared = table.get(value);
  if (shared !== undefined) return shared;
  if (table.size < INTERN_LIMIT_PER_KEY) table.set(value, value);
  return value;
}

/** Test/telemetry probe: the canonical instance for a value, or undefined when it was never interned. */
export function internedFrontmatterValue(key: string, value: string): string | undefined {
  return internedByKey.get(key)?.get(value);
}

/** Replace each internable enum-like string on a parsed frontmatter object with its shared instance. */
export function internFrontmatterValues(frontmatter: MemoryFrontmatter): void {
  const values: InternableValues = frontmatter;
  for (const key of INTERN_KEYS) {
    const value = values[key];
    if (value !== undefined) values[key] = internFrontmatterValue(key, value);
  }
}
