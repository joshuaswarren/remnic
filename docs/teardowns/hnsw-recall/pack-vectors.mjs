// Packs text embeddings into the headerless int8 file bench.mts reads.
//
// Usage: node pack-vectors.mjs <rows> < vectors.txt > vectors.i8
//   stdin: one `<label> <v1> <v2> ...` line per vector (GloVe text format).
//   A two-field word2vec header line is skipped. Labels are dropped.
//
// Each vector is scaled so its largest component is 127. Cosine similarity ignores
// that scale, so rounding is the only change.

import { createInterface } from "node:readline";

const rows = Number(process.argv[2]);
if (!Number.isInteger(rows) || rows < 1) {
  console.error("usage: pack-vectors.mjs <rows> < vectors.txt > vectors.i8");
  process.exit(2);
}

const packed = [];
for await (const line of createInterface({ input: process.stdin })) {
  const values = line.trim().split(" ").slice(1).map(Number);
  if (packed.length === 0 && values.length === 1) continue;
  const peak = Math.max(...values.map(Math.abs));
  if (!(peak > 0) || (packed.length > 0 && values.length !== packed[0].length)) {
    throw new Error(`row ${packed.length + 1} is not a usable vector`);
  }
  packed.push(Buffer.from(values.map((value) => Math.round((value / peak) * 127))));
  if (packed.length === rows) break;
}
if (packed.length < rows) throw new Error(`stdin held ${packed.length} vectors, not ${rows}`);
process.stdout.write(Buffer.concat(packed));
