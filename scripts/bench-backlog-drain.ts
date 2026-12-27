/**
 * Backlog drain throughput harness.
 *
 * Runs the real scheduler, claim store, queue and buffer on a synthetic
 * backlog. Only the model is simulated: it waits, then returns one fact. Run it
 * before and after a scheduler or drain change:
 *
 *   node_modules/.bin/tsx scripts/bench-backlog-drain.ts [--seconds 60] [--concurrency 1] [--stuck 16]
 *
 * --worker runs with the standalone worker's slot policy. --pressure fills
 * the live session cap with a mix of one-turn and 48-turn sessions. Compare
 * completed claims as well as model throughput: a partial drain isn't a slot.
 *
 * The backlog has the shape that stalled a deployment in December 2026:
 *   - The first claim page holds only sessions whose first batch the model
 *     cannot parse. The batches behind it are fine.
 *   - More claims wait behind that page.
 *   - Live sessions have no claim yet.
 * `--stuck 0` gives a healthy backlog of the same size.
 *
 * Time is scaled by 108: a 108 s model call takes 1 s, and the poll,
 * retry and breaker delays shrink by the same factor. Disk and CPU work is not scaled, so
 * the result compares two builds. It does not predict a deployment's rate.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { wireBacklogScheduler } from "../packages/remnic-core/src/orchestration/backlog-scheduler.js";
import { Orchestrator } from "../packages/remnic-core/src/orchestrator.js";
import { bufferSessionFileName } from "../packages/remnic-core/src/storage/buffer-session-files.js";
import {
  makeHarmonicLifecycleConfig,
  singleFactResult,
  sleep,
  stubExtraction,
} from "../packages/remnic-core/src/testing/orchestrator-lite.js";
import type { BufferTurn, ExtractionResult } from "../packages/remnic-core/src/types.js";

const TIME_SCALE = 108;
const MODEL_CALL_MS = 108_000 / TIME_SCALE;
const POLL_MS = Math.round(15_000 / TIME_SCALE);
const RETRY_BASE_MS = Math.round(30_000 / TIME_SCALE);
const RETRY_MAX_MS = Math.round((15 * 60_000) / TIME_SCALE);
/** The config default, scaled. Unscaled, one breaker trip would end the run. */
const BREAKER_COOLDOWN_MS = Math.round(300_000 / TIME_SCALE);

const FIRST_PAGE = 16;
const CLAIMS = 48;
const LIVE_SESSIONS = 24;
const TURNS_PER_SESSION = 12;
const TURN_CHARS = 1_500;
const BATCH_CHARS = 6_000;
const STUCK_MARK = "unparseable";

const { values } = parseArgs({
  options: {
    seconds: { type: "string", default: "60" },
    concurrency: { type: "string", default: "1" },
    stuck: { type: "string", default: String(FIRST_PAGE) },
    worker: { type: "boolean", default: false },
    pressure: { type: "boolean", default: false },
  },
});
const seconds = Number(values.seconds);
const concurrency = Number(values.concurrency);
const stuckSessions = Number(values.stuck);
if (!(seconds > 0) || !Number.isInteger(concurrency) || concurrency < 1 || !(stuckSessions >= 0)) {
  throw new Error("--seconds must be positive, --concurrency a positive integer and --stuck zero or more");
}

function sessionTurns(key: string, stuck: boolean, length: number): BufferTurn[] {
  return Array.from({ length }, (_, index) => {
    const head = `${stuck && index === 0 ? STUCK_MARK : "turn"} ${index} of ${key}. `;
    return {
      role: index % 2 === 0 ? "user" : "assistant",
      content: head.padEnd(TURN_CHARS, "word "),
      timestamp: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
      sessionKey: key,
    };
  });
}

/** Batches the model finished, without the unparseable ones. A call still running at the end does not count. */
const good: BufferTurn[][] = [];
let failedCalls = 0;

async function modelReply(turns: BufferTurn[]): Promise<ExtractionResult> {
  await sleep(MODEL_CALL_MS);
  if (turns.some((turn) => turn.content.startsWith(STUCK_MARK))) {
    failedCalls += 1;
    return {
      facts: [],
      entities: [],
      questions: [],
      profileUpdates: [],
      extractionFailure: "local_llm_error",
      extractionFailureClass: "local_llm_parse_rejected",
    };
  }
  good.push(turns);
  return singleFactResult(`fact from ${turns[0]?.content.slice(0, 60) ?? "nothing"}`);
}

const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-drain-bench-"));
try {
  const orchestrator = new Orchestrator(
    makeHarmonicLifecycleConfig(memoryDir, {
      extractionMinChars: 0,
      extractionMinUserTurns: 1,
      extractionQueueConcurrency: concurrency,
      extractionPromptMaxChars: BATCH_CHARS,
      extractionRetryScheduleMs: [RETRY_BASE_MS, RETRY_BASE_MS, RETRY_BASE_MS],
      extractionBreakerCooldownMs: BREAKER_COOLDOWN_MS,
      bufferMaxSessions: values.pressure ? LIVE_SESSIONS + 1 : 4_000,
      localLlmEnabled: true,
      localLlmModel: "bench-model",
    })
  );
  stubExtraction(orchestrator, modelReply);
  if (values.worker) orchestrator.extractionQueueCoordinator.useDedicatedDrainWorkerSlots();

  // Claims are listed by file name, so the first names are the first page.
  const claimKeys = Array.from({ length: CLAIMS }, (_, index) => `claimed-${index}`).sort((left, right) =>
    bufferSessionFileName(left) < bufferSessionFileName(right) ? -1 : 1
  );
  const liveKeys = Array.from({ length: LIVE_SESSIONS }, (_, index) => `live-${index}`);
  const claims = orchestrator.storage.bufferDrainClaims();
  let total = 0;
  for (const [index, key] of [...claimKeys, ...liveKeys].entries()) {
    const length = values.pressure && index >= CLAIMS ? (index % 4 === 0 ? 1 : 48) : TURNS_PER_SESSION;
    total += length;
    await orchestrator.storage.saveBufferSession(key, {
      turns: sessionTurns(key, index < stuckSessions, length),
      lastExtractionAt: null,
      extractionCount: 0,
    });
  }
  for (const key of claimKeys) {
    const at = new Date(0).toISOString();
    await claims.claimFromSessionFile(key, {
      ownerId: "seed",
      pid: process.pid,
      host: "bench",
      acquiredAt: at,
      heartbeatAt: at,
      leaseMs: 1,
    });
  }

  const scheduler = wireBacklogScheduler(orchestrator, {
    pollMs: POLL_MS,
    retryBaseMs: RETRY_BASE_MS,
    retryMaxMs: RETRY_MAX_MS,
  });
  const startedMs = performance.now();
  scheduler.start();
  await sleep(seconds * 1_000);
  const elapsed = (performance.now() - startedMs) / 1_000;
  const extracted = new Set(good.flat().map((turn) => `${turn.sessionKey} ${turn.timestamp}`));
  const sessions = new Set(good.flat().map((turn) => turn.sessionKey));
  const sessionsDrained = scheduler.snapshot().counters.processed;
  const modelCalls = good.length + failedCalls;
  await scheduler.stop();
  console.log(
    JSON.stringify({
      concurrency,
      stuckSessions,
      seconds: Math.round(elapsed),
      totalTurns: total,
      turnsExtracted: extracted.size,
      turnsPerSecond: Number((extracted.size / elapsed).toFixed(2)),
      sessionsReached: sessions.size,
      liveSessionsReached: liveKeys.filter((key) => sessions.has(key)).length,
      sessionsDrained,
      modelCalls,
      failedCalls,
    })
  );
} finally {
  await rm(memoryDir, { recursive: true, force: true });
}
process.exit(0);
