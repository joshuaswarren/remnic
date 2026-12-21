import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { QmdClient } from "./qmd.js";

// Compatibility coverage for the QMD v2.9.0 pin (docs/qmd-2.9.0.md): upstream
// commit ab589cb adds a crash-recoverable embed lock and the #938 idle-unload
// race fix. Remnic never sees upstream internals — it spawns the `qmd` CLI —
// so these tests run real fake-qmd subprocesses through runQmd and assert the
// client-side contract: a crashed embed child releases the mutex and stays
// retryable, lock contention retries instead of parking in backoff, and a
// post-idle reload-slowed embed within budget still succeeds.

const skipOnWindows = process.platform === "win32" ? "fake-qmd uses POSIX shell scripts" : false;

type ClientInternals = { available: boolean | null };

function makeClient(qmdPath: string): QmdClient {
  const client = new QmdClient("memories", 3, { qmdPath });
  // SAFETY: the stub marks the client installed so the embed path runs; probe
  // coverage lives in the dedicated probe tests.
  const internals: ClientInternals = client as never;
  internals.available = true;
  return client;
}

function writeFakeQmd(dir: string, body: string): string {
  const path = join(dir, "fake-qmd");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

test("qmd 2.9.0 compat: crashed embed child releases the lock and the retry recovers", { skip: skipOnWindows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "qmd-crash-lock-"));
  // First embed leaves an on-disk lock then SIGKILLs itself (crash); the next
  // embed, as upstream 2.9.0 does, recovers the stale lock and exits clean.
  // The script resolves its own directory from $0 so a TMPDIR containing a
  // literal $ expression cannot re-expand inside the generated shell source.
  const qmd = writeFakeQmd(
    dir,
    `FIXTURE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$1" = "embed" ]; then
  if [ -f "$FIXTURE_DIR/embed.lock" ]; then
    echo "recovered stale embed lock" >> "$FIXTURE_DIR/invocations.log"
    rm -f "$FIXTURE_DIR/embed.lock"
    exit 0
  fi
  touch "$FIXTURE_DIR/embed.lock"
  kill -9 $$
fi
exit 0`
  );
  const client = makeClient(qmd);

  await assert.rejects(client.embedCollectionStrict("memories--project"));
  // The crash left its lock file behind — the fixture for the recovery leg.
  assert.equal(existsSync(join(dir, "embed.lock")), true);

  client.resetUpdateThrottles();
  // A wedged in-process lock or a permanent suppression would never reach the
  // subprocess again; resolving here proves the mutex was released on kill.
  await client.embedCollectionStrict("memories--project");
  assert.match(readFileSync(join(dir, "invocations.log"), "utf8"), /recovered stale embed lock/);
  assert.equal(existsSync(join(dir, "embed.lock")), false);
});

test("qmd 2.9.0 compat: embed blocked by a held lock retries instead of parking in backoff", { skip: skipOnWindows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "qmd-busy-lock-"));
  // A live second embed holds the store lock on the first attempt (SQLite
  // BUSY signature); the retry sees it released and succeeds.
  const qmd = writeFakeQmd(
    dir,
    `FIXTURE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$1" = "embed" ]; then
  n=$(cat "$FIXTURE_DIR/attempts" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$FIXTURE_DIR/attempts"
  if [ "$n" -lt 2 ]; then
    echo "Error: database is locked" >&2
    exit 1
  fi
  exit 0
fi
exit 0`
  );
  const client = makeClient(qmd);
  client.resetUpdateThrottles();

  await client.embedCollectionStrict("memories--project");
  // Exactly the in-runQmd mutation retry — no backoff park, no second embed.
  assert.equal(readFileSync(join(dir, "attempts"), "utf8").trim(), "2");
});

test("qmd 2.9.0 compat: idle-unload reload latency inside the embed budget still succeeds", { skip: skipOnWindows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "qmd-idle-unload-"));
  // After an idle unload the next embed pays a model reload; upstream still
  // answers inside remnic's embed budget, so a slow-but-alive child is a
  // success, not a crash or a timeout.
  const qmd = writeFakeQmd(
    dir,
    `FIXTURE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "$1" = "embed" ]; then
  echo "reloading model after idle unload" >> "$FIXTURE_DIR/invocations.log"
  sleep 1
  exit 0
fi
exit 0`
  );
  const client = makeClient(qmd);
  client.resetUpdateThrottles();

  await client.embedCollectionStrict("memories--project");
  assert.match(readFileSync(join(dir, "invocations.log"), "utf8"), /reloading model after idle unload/);
});
