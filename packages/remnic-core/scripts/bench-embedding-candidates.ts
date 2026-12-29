/** Run unchanged on both revisions: node --import tsx packages/remnic-core/scripts/bench-embedding-candidates.ts */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseConfig } from "../src/config.js";
import { prepareEmbeddingCosine } from "../src/embedding-cosine.js";
import { EmbeddingFallback } from "../src/embedding-fallback.js";
import { registerHostEmbeddingProvider } from "../src/host-embedding-provider.js";

const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-candidates-"));
const model = "seeded-384";
let seed = 1759;
function vector() {
  return Array.from({ length: 384 }, () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 0x8000_0000 - 1;
  });
}
const queries = Array.from({ length: 5 }, vector);
const unregister = registerHostEmbeddingProvider(memoryDir, {
  id: model, embed: async (text) => queries[Number(text)],
});
try {
  const rows = Array.from({ length: 4096 }, (_, i) => ({
    id: `mem-${i}`, path: `namespaces/${i % 8}/facts/${i}.md`, vector: vector(),
  }));
  const entries = Object.fromEntries(rows.map(({ id, path, vector }) => [id, { path, vector }]));
  await mkdir(path.join(memoryDir, "state"));
  const index = { version: 1, provider: "host", model, entries };
  await writeFile(path.join(memoryDir, "state", "embeddings.json"), JSON.stringify(index));
  const fallback = new EmbeddingFallback(parseConfig({
    memoryDir, embeddingFallbackEnabled: true, embeddingAnnIndexEnabled: false, openaiApiKey: false,
  }));
  const limit = 15;
  for (const pathPrefix of [undefined, "namespaces/3/"]) {
    const expected = queries.map((query) => {
      const cosine = prepareEmbeddingCosine(query, new WeakMap());
      return rows.filter((row) => !pathPrefix || row.path.startsWith(pathPrefix))
        .map(({ id, path, vector }) => ({ id, path, score: cosine(vector) }))
        .sort((a, b) => b.score - a.score).slice(0, limit);
    });
    const wall: number[] = [];
    const cpu: number[] = [];
    for (let round = -10; round < 51; round++) {
      const i = (round + 10) % queries.length;
      const usage = process.cpuUsage();
      const start = performance.now();
      const hits = await fallback.search(String(i), limit, { pathPrefix });
      const elapsed = performance.now() - start;
      const { user, system } = process.cpuUsage(usage);
      if (round === -10) {
        assert.equal(hits.length, limit);
        assert.throws(() => assert.deepEqual(hits.toReversed(), expected[i]), assert.AssertionError);
      }
      assert.deepEqual(hits, expected[i]);
      if (round >= 0) {
        wall.push(elapsed);
        cpu.push((user + system) / 1000);
      }
    }
    for (const [metric, samples] of Object.entries({ wall, cpu })) {
      samples.sort((a, b) => a - b);
      console.log(pathPrefix ?? "all", metric, "p50/p95 ms", samples[25].toFixed(3), samples[48].toFixed(3));
    }
  }
} finally {
  unregister();
  await rm(memoryDir, { recursive: true, force: true });
}
