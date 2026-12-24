/**
 * What reading all entities costs after another process changed one of them.
 * The result must equal a read with empty caches.
 *
 *   node --conditions=remnic-source --import tsx scripts/bench/entity-read-under-writes.ts [entities] [reads]
 */
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { clearMemoryCache } from "../../packages/remnic-core/src/memory-cache.js";
import { StorageManager } from "../../packages/remnic-core/src/storage.js";

const [entities = 7_800, reads = 5] = process.argv.slice(2).map(Number);

function document(index: number, version: number): string {
  const stamp = "2026-01-15T10:00:00.000Z";
  const facts = Array.from({ length: 12 }, (_, fact) => `- Fact ${fact} about person ${index}, version ${version}, with some more words to read.`);
  return `# Person ${index}\n\n**Type:** person\n**Updated:** ${stamp}\n\n## Facts\n\n${facts.join("\n")}\n`;
}

async function readCalls(): Promise<number> {
  return Number(/syscr: (\d+)/.exec(await readFile("/proc/self/io", "utf8"))?.[1] ?? 0);
}

const root = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-read-"));
try {
  const storage = new StorageManager(root);
  await storage.ensureDirectories();
  const dir = path.join(root, "entities");
  await mkdir(dir, { recursive: true });
  for (let start = 0; start < entities; start += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, entities - start) }, (_, offset) =>
        writeFile(path.join(dir, `person-${start + offset}.md`), document(start + offset, 0)),
      ),
    );
  }
  for (let read = 1; read <= reads; read += 1) {
    if (read > 1) {
      // Another process changes one entity and advances the shared version.
      await writeFile(path.join(dir, `person-${read * 31}.md`), document(read * 31, read));
      appendFileSync(path.join(storage.stateDir, ".entity-mutation-version.log"), "x");
    }
    const [calls, cpu, started] = [await readCalls(), process.cpuUsage(), performance.now()];
    const found = await storage.readAllEntityFiles();
    const used = process.cpuUsage(cpu);
    console.log(
      `read ${read}: ${found.length} entities, ${Math.round(performance.now() - started)} ms, CPU ${Math.round((used.user + used.system) / 1000)} ms, ${(await readCalls()) - calls} read calls`,
    );
  }
  const cached = (await storage.readAllEntityFiles()).map((entity) => JSON.stringify(entity)).sort();
  clearMemoryCache();
  const fresh = (await storage.readAllEntityFiles()).map((entity) => JSON.stringify(entity)).sort();
  console.log(`cached and fresh read: ${JSON.stringify(cached) === JSON.stringify(fresh) ? "identical" : "DIFFERENT"}`);
} finally {
  await rm(root, { recursive: true, force: true });
}
