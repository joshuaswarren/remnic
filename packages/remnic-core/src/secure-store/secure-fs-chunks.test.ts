/**
 * Tests for the chunked maybe-encrypted file writer (wFQ review round 1 on
 * #3795): a refused chunk stream must not leak the temp file's FileHandle and
 * must not leave a temp behind, and the temp/final file must be owner-only
 * (0o600) even under a permissive umask — the content is buffered
 * conversation text.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { writeMaybeEncryptedFileChunks } from "../secure-store/secure-fs.js";

function openFdCount(): number {
  return readdirSync("/proc/self/fd").length;
}

function* chunksThenBoom(chunks: string[]): Generator<string> {
  for (const chunk of chunks) yield chunk;
  throw new Error("body-bound refusal mid-stream");
}

test("a refused chunked write closes its handle and leaves no temp", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-chunks-"));
  const target = path.join(dir, "body.json");
  assert.ok(existsSync("/proc/self/fd"), "fd-leak detection needs /proc/self/fd (Linux)");
  const before = openFdCount();
  for (let i = 0; i < 20; i += 1) {
    await assert.rejects(
      () => writeMaybeEncryptedFileChunks(target, chunksThenBoom(["a", "b", "c"]), null),
      /body-bound refusal/,
    );
  }
  assert.equal(openFdCount(), before, "20 refused writes must not leak file handles");
  assert.ok(!existsSync(`${target}.tmp-chunks`), "no temp file is left behind");
  assert.ok(!existsSync(target), "a refused write never creates the target");
  rmSync(dir, { recursive: true, force: true });
});

test("a successful chunked write lands owner-only even under a permissive umask", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-chunks-"));
  const target = path.join(dir, "body.json");
  const previousUmask = process.umask(0o000);
  try {
    await writeMaybeEncryptedFileChunks(target, ["one", "two", "three"], null);
  } finally {
    process.umask(previousUmask);
  }
  assert.equal(statSync(target).mode & 0o777, 0o600, "the final file must be 0600 with umask 000");
  assert.equal(readFileSync(target, "utf8"), "onetwothree");
  rmSync(dir, { recursive: true, force: true });
});
