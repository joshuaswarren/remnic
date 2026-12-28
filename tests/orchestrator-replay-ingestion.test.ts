import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// #1526 seam 20: ingestReplayBatch/queueBufferedExtraction moved to
// orchestration/turn-ingestion.ts; member reads go through `this.deps`.
const TURN_INGESTION_PATH = resolve(
  import.meta.dirname,
  "..",
  "packages",
  "remnic-core",
  "src",
  "orchestration",
  "turn-ingestion.ts"
);

test("ingestReplayBatch enqueues replay slices without clearing shared buffer", () => {
  const source = readFileSync(TURN_INGESTION_PATH, "utf-8");

  assert.match(
    source,
    /if \(shouldSkipImplicitExtraction\(this\.deps\.config\)\) \{[\s\S]*ingestReplayBatch: skipping implicit extraction because captureMode=explicit[\s\S]*return;\s*\}/m,
    "replay ingestion should honor explicit capture mode and skip implicit extraction paths"
  );
  assert.match(
    source,
    /skipDedupeCheck:\s*true,\s*forceExtractionAttempt:\s*true,\s*clearBufferAfterExtraction:\s*false,\s*skipCharThreshold:\s*true,/m,
    "replay ingestion should bypass dedupe/minimum thresholds and preserve the live smart buffer"
  );
  assert.match(
    source,
    /for \(const sessionSlice of splitTurnsBySourceValidAt\(sessionTurns\)\) \{[\s\S]{0,4096}bufferKey:\s*key,[\s\S]{0,512}targetValidAtMs:\s*targetSourceValidAtSortMs\(sessionSlice\),[\s\S]{0,2048}sortedSlices[\s\S]{0,2048}for \(const \{ bufferKey, turns: sessionSlice \} of sortedSlices\) \{[\s\S]{0,2048}skipDedupeCheck:\s*true,[\s\S]{0,256}clearBufferAfterExtraction:\s*false,[\s\S]{0,256}skipCharThreshold:\s*true,[\s\S]{0,256}skipUserTurnThreshold:\s*true,[\s\S]{0,256}bufferKey,/m,
    "replay ingestion should globally order source slices while preserving the session-specific buffer key and threshold bypasses"
  );
  // #1526 seam 25: module-level replay helpers moved to
  // orchestration/orchestrator-helpers.ts.
  const orchestratorSource = readFileSync(
    resolve(import.meta.dirname, "..", "packages", "remnic-core", "src", "orchestration", "orchestrator-helpers.ts"),
    "utf-8"
  );
  assert.match(
    orchestratorSource,
    /function sourceValidAtContextTurns\([\s\S]*targetStart: number,[\s\S]*targetEnd: number,[\s\S]*contextValidAtMs > targetValidAtMs[\s\S]*\.sort\(\(a, b\) => \{[\s\S]*if \(a\.validAtMs < b\.validAtMs\) return -1;[\s\S]*if \(a\.validAtMs > b\.validAtMs\) return 1;[\s\S]*return a\.index < b\.index \? -1 : 1;[\s\S]*\.slice\(-SOURCE_VALID_AT_CONTEXT_TURNS\)[\s\S]*asExtractionContextTurn/m,
    "source-dated replay context should be selected by source time, not input adjacency, while excluding future-dated turns"
  );
  assert.match(
    source,
    /for \(const \{ bufferKey, turns: sessionSlice \} of sortedSlices\) \{[\s\S]{0,2048}await new Promise<void>\(\(resolve, reject\)[\s\S]{0,1024}onTaskSettled: \(err, result\) =>[\s\S]{0,512}?resolve\(\),[\s\S]{0,512}\.catch\(reject\);/m,
    "replay ingestion should settle each ordered slice before submitting the next so a batch failure surfaces in order"
  );
});

test("queueBufferedExtraction preserves explicit false clearBufferAfterExtraction", () => {
  const source = readFileSync(TURN_INGESTION_PATH, "utf-8");

  assert.match(
    source,
    /clearBufferAfterExtraction:\s*options\.clearBufferAfterExtraction\s*\?\?\s*true,/m,
    "queue options should preserve explicit false clearBufferAfterExtraction values"
  );
});

test("runExtraction threshold bypasses are explicit and independent", () => {
  const source = readFileSync(
    resolve(import.meta.dirname, "..", "packages", "remnic-core", "src", "orchestration", "extraction-run.ts"),
    "utf-8"
  );

  assert.match(
    source,
    /const skipCharThreshold = options\.skipCharThreshold \?\? false;/m,
    "runExtraction should support explicit char-threshold bypass"
  );
  assert.match(
    source,
    /const skipUserTurnThreshold = options\.skipUserTurnThreshold \?\? false;/m,
    "runExtraction should support explicit user-turn threshold bypass"
  );
  assert.match(
    source,
    /const userTurns = targetTurns\.filter\(\(t\) => t\.role === "user"\);\s*const totalChars = targetTurns\.reduce\(/m,
    "runExtraction should compute threshold inputs from non-context target turns"
  );
  assert.match(
    source,
    /const belowCharThreshold = totalChars < this\.config\.extractionMinChars;\s*const belowUserTurnThreshold =\s*!skipUserTurnThreshold &&\s*userTurns\.length < this\.config\.extractionMinUserTurns;/m,
    "runExtraction should keep char and user-turn threshold bypasses separate"
  );
  assert.match(
    source,
    /if \(\(!skipCharThreshold && belowCharThreshold\) \|\| belowUserTurnThreshold\)/m,
    "threshold checks should honor only their explicit bypass flag"
  );
});

test("queueBufferedExtraction settles task callbacks on dedupe skip", () => {
  const source = readFileSync(TURN_INGESTION_PATH, "utf-8");

  assert.match(
    source,
    /if \(\s{0,8}!options\.skipDedupeCheck\s{0,8}&&\s{0,8}!this\.deps\.shouldQueueExtraction\(turnsToExtract,\s{0,8}\{\s{0,8}bufferKey(?:\s{0,8},\s{0,8}commit:\s{0,8}(?:true|false))?\s{0,8}\}\)\s{0,8}\) \{[\s\S]{0,4096}options\.onTaskSettled\?\.\(undefined,\s{0,8}\{[\s\S]{0,4096}reason:\s{0,8}"dedupe"[\s\S]{0,4096}\}\);[\s\S]{0,4096}return;/m,
    "dedupe skip path should settle any task callback to avoid hanging replay promises"
  );
});
