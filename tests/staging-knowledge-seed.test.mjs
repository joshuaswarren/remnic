import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

import { startServer } from "../packages/remnic-server/src/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repoRoot, "scripts/staging-knowledge/seed-and-verify.mjs");

async function freePort() {
  const server = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address()?.port;
    if (!Number.isInteger(port)) throw new Error("no loopback port");
    return port;
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function runScript(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function waitReady(port, token) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/engram/v1/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (response.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("server did not become ready");
}

test("staging knowledge seed script is discoverable through memory search on a live server", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "staging-knowledge-test-"));
  const memoryDir = path.join(tempDir, "memory");
  const token = "staging-seed-test-token";
  const previousMemoryDir = process.env.REMNIC_MEMORY_DIR;
  process.env.REMNIC_MEMORY_DIR = memoryDir;
  let server;
  try {
    const configPath = path.join(tempDir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        remnic: {
          memoryDir,
          qmdEnabled: false,
          qmdDaemonEnabled: false,
          searchBackend: "orama",
          namespacesEnabled: true,
          qmdMaintenanceDebounceMs: 1000,
          namespacePolicies: [
            { name: "remnic-relay", readPrincipals: ["*"], writePrincipals: ["staging-seed-test"] },
            { name: "openclaw", readPrincipals: ["*"], writePrincipals: ["staging-seed-test"] },
          ],
        },
        server: { authToken: token, principal: "staging-seed-test", adminConsoleEnabled: false },
      }),
      "utf8",
    );
    const port = await freePort();
    server = await startServer({ configPath, host: "127.0.0.1", port, authToken: token });
    await waitReady(server.port, token);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const env = { REMNIC_STAGING_URL: baseUrl, REMNIC_STAGING_TOKEN: token };

    // 1. Seed: both scopes written through the real HTTP write path.
    const seeded = await runScript(["--seed-only"], env);
    assert.equal(
      seeded.code,
      0,
      `seed-only must exit 0.\nstdout:\n${seeded.stdout}\nstderr:\n${seeded.stderr}`,
    );

    // Search backends index writes asynchronously — on a live deployment the
    // daemon/maintenance cadence does this; here the test plays that role
    // in-process so verification is deterministic rather than timing luck.
    const scheduler = server.service.orchestrator.maintenanceScheduler;
    assert.ok(scheduler, "server must expose its maintenance scheduler");
    const indexed = await scheduler.requestQmdMaintenanceCompletion();
    assert.equal(indexed, true, "maintenance pass must complete");

    // 2. Verify: every record discoverable via the ranked memory-search API.
    const verifiedFirst = await runScript(["--verify-only"], env);
    assert.equal(
      verifiedFirst.code,
      0,
      `verify-only must exit 0.\nstdout:\n${verifiedFirst.stdout}\nstderr:\n${verifiedFirst.stderr}`,
    );
    assert.match(verifiedFirst.stdout, /scope remnic-relay: 3\/3 records present and queryable/);
    assert.match(verifiedFirst.stdout, /scope openclaw: 3\/3 records present and queryable/);

    // 3. Idempotent re-seed: duplicate suppression replays cleanly.
    const reseeded = await runScript(["--seed-only"], env);
    assert.equal(reseeded.code, 0, `re-seed must exit 0.\nstderr:\n${reseeded.stderr}`);
    assert.match(reseeded.stdout, /already present, replayed idempotently/);

    // 4. Verify-only confirms presence without mutating.
    const verified = await runScript(["--verify-only"], env);
    assert.equal(
      verified.code,
      0,
      `verify-only must exit 0.\nstdout:\n${verified.stdout}\nstderr:\n${verified.stderr}`,
    );
    assert.match(verified.stdout, /OK — seed data is present and queryable in every repo scope/);

    // 4. Missing environment fails fast with a clear message.
    const bare = await runScript([], {
      REMNIC_STAGING_URL: "",
      REMNIC_STAGING_TOKEN: "",
    });
    assert.equal(bare.code, 1);
    assert.match(bare.stderr, /REMNIC_STAGING_URL and REMNIC_STAGING_TOKEN must both be set/);
  } finally {
    if (server) {
      server.cancelStartupSync();
      server.abortDeferredInit();
      await server.httpServer.stop();
    }
    if (previousMemoryDir === undefined) delete process.env.REMNIC_MEMORY_DIR;
    else process.env.REMNIC_MEMORY_DIR = previousMemoryDir;
    await rm(tempDir, { recursive: true, force: true });
  }
}, 180_000);
