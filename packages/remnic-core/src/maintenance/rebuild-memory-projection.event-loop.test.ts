/**
 * Event-loop lag regression for the projection rebuild.
 *
 * Checks 133-135: the converge-watch projection rebuild materialized the
 * whole corpus and wrote the SQLite snapshot in single synchronous turns,
 * stalling /health and /engram/v1/recall for seconds at a time. The rebuild
 * now chunks the currentRows map and the snapshot insert batches with a
 * cooperative yield between chunks. This test rebuilds a corpus in-process
 * under a live event-loop delay histogram and asserts the p99 stall stays
 * bounded while every row still lands in the projection.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";
import { readdir, utimes } from "node:fs/promises";
import { getMemoryProjectionPath } from "../memory-projection-store.js";
import { openProjectionReadonly } from "../memory-projection-store.js";
import { yieldToEventLoopTelemetry } from "../recall-qos.js";
import {
  projectionWriteChunkTelemetry,
  projectionWriteFaultForTests,
  rebuildMemoryProjection,
} from "./rebuild-memory-projection.js";

const FACT_COUNT = 4_000;
const BODY_BYTES = 1024;
const FIXED_NOW = "2026-06-01T00:00:00.000Z";
// Generous CI bounds: the un-chunked version held the loop for the full
// multi-second rebuild on this corpus size; chunked turns should stay far
// below this on any healthy runner.
const P99_LAG_BUDGET_MS = 500;

function factId(index: number): string {
  // Deterministic but keeps the documented {category}-{timestamp}-{4-char}
  // shape: fixed epoch ms + a deterministic base36 suffix.
  return `fact-1767225600000-${((index * 7919) % 46656).toString(36).padStart(4, "0")}`;
}

async function writeCorpus(memoryDir: string): Promise<void> {
  const factDir = path.join(memoryDir, "facts", "2026-01-01");
  await mkdir(factDir, { recursive: true });
  const workers = Array.from({ length: 16 }, async (_, worker) => {
    for (let index = worker; index < FACT_COUNT; index += 16) {
      const id = factId(index);
      const body = Buffer.alloc(BODY_BYTES, 97);
      body.write(`fact ${id} `);
      const markdown =
        `---\nid: ${id}\ncategory: fact\nconfidence: 0.5\n` +
        `created: 2026-01-01T00:00:00.000Z\nupdated: 2026-01-01T00:00:00.000Z\n` +
        `status: active\nsource: synthetic\n---\n\n${body.toString("utf8")}\n`;
      await writeFile(path.join(factDir, `${id}.md`), markdown);
    }
  });
  await Promise.all(workers);
}

test(
  "projection rebuild keeps event-loop lag bounded while writing every row",
  { timeout: 300_000 },
  async () => {
    const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-lag-"));
    try {
      await writeCorpus(memoryDir);
      const yieldsBefore = yieldToEventLoopTelemetry.calls;
      const histogram = monitorEventLoopDelay({ resolution: 5 });
      histogram.enable();
      try {
        const result = await rebuildMemoryProjection({
          memoryDir,
          dryRun: false,
          now: new Date(FIXED_NOW),
        });
        assert.equal(result.currentRows, FACT_COUNT);
      } finally {
        histogram.disable();
      }
      // The chunking itself, not just the lag number: without cooperative
      // turns this count is 0 no matter how fast the runner is.
      const yieldsDuring = yieldToEventLoopTelemetry.calls - yieldsBefore;
      assert.ok(
        yieldsDuring >= 6,
        `expected the rebuild to yield cooperatively, saw ${yieldsDuring} yields`,
      );
      // Pin the write chunking specifically: 4000 rows must land in 4
      // committed insert transactions (0 on the single-transaction build).
      assert.ok(
        projectionWriteChunkTelemetry.chunks >= 4,
        `expected >=4 committed insert chunks, saw ${projectionWriteChunkTelemetry.chunks}`,
      );

      const p99ms = histogram.percentile(99) / 1e6;
      const maxMs = histogram.max / 1e6;
      console.log(`event-loop lag during rebuild: p99=${p99ms.toFixed(1)}ms max=${maxMs.toFixed(1)}ms`);
      assert.ok(
        p99ms < P99_LAG_BUDGET_MS,
        `p99 event-loop lag ${p99ms.toFixed(1)}ms exceeds ${P99_LAG_BUDGET_MS}ms budget`,
      );

      const db = openProjectionReadonly(memoryDir);
      assert.ok(db, "projection was not written");
      try {
        // SAFETY: memory_current is written by rebuildMemoryProjection with an
        // integer COUNT(*) column; the row always exists after a successful build.
        const count = db.prepare("SELECT COUNT(*) AS n FROM memory_current").get() as { n: number };
        assert.equal(count.n, FACT_COUNT);
      } finally {
        db.close();
      }
    } finally {
      await rm(memoryDir, { recursive: true, force: true });
    }
  },
);

test(
  "mid-write failure removes the staged projection and its sidecars",
  { timeout: 300_000 },
  async () => {
    const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-throw-"));
    try {
      // 1001 unique facts puts a second write chunk in play; the injected
      // fault throws inside it so the staged db is half-written when it fails.
      const factDir = path.join(memoryDir, "facts", "2026-01-01");
      await mkdir(factDir, { recursive: true });
      const body = Buffer.alloc(512, 97);
      const frontmatter = (id: string) =>
        `---\nid: ${id}\ncategory: fact\nconfidence: 0.5\n` +
        `created: 2026-01-01T00:00:00.000Z\nupdated: 2026-01-01T00:00:00.000Z\n` +
        `status: active\nsource: synthetic\n---\n\n${body.toString("utf8")}\n`;
      for (let index = 0; index < 1001; index += 1) {
        const id = factId(index);
        await writeFile(path.join(factDir, `${id}.md`), frontmatter(id));
      }

      // A crash-leftover staging file must be swept at rebuild start even when
      // this rebuild then fails.
      const outputPath = getMemoryProjectionPath(memoryDir);
      const stale = `${outputPath}.tmp-1-ancient-ab`;
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(stale, "stale");
      await utimes(stale, new Date(0), new Date(0));

      projectionWriteFaultForTests.chunkIndex = 1;
      try {
        await assert.rejects(
          rebuildMemoryProjection({ memoryDir, dryRun: false, now: new Date(FIXED_NOW) }),
          /injected projection write failure/,
        );
      } finally {
        projectionWriteFaultForTests.chunkIndex = -1;
      }

      const leftovers = (await readdir(path.dirname(outputPath))).filter(
        (name) => name.includes(".tmp-"),
      );
      assert.deepEqual(leftovers, [], `staging file/sidecars leaked: ${leftovers.join(", ")}`);
    } finally {
      await rm(memoryDir, { recursive: true, force: true });
    }
  },
);
