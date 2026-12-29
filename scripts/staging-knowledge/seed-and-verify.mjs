#!/usr/bin/env node
/**
 * Seeds adjacent-repo knowledge into a staging Remnic server and confirms
 * every record is discoverable through the ranked memory-search API.
 *
 * Usage:
 *   node scripts/staging-knowledge/seed-and-verify.mjs [--verify-only | --seed-only]
 *
 * Environment:
 *   REMNIC_STAGING_URL    Base URL of the staging server (e.g. https://staging.example.internal)
 *   REMNIC_STAGING_TOKEN  Bearer token with memory_store + memory_search access to both scopes
 *
 * Default mode seeds (idempotent: re-runs hit the server's duplicate
 * suppression) then verifies. `--verify-only` skips seeding, so CI can
 * confirm previously-seeded data is present and queryable. `--seed-only`
 * seeds without verifying — useful when indexing runs on a separate cadence
 * and verification happens later.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ErrorBodySchema,
  MemorySearchResponseSchema,
  MemoryStoreWriteResponseSchema,
  StagingKnowledgeSeedFixtureSchema,
} from "./seed-schema.mjs";

// Search backends index writes asynchronously; allow lag before failing.
const VERIFY_DEADLINE_MS = 90_000;
const VERIFY_POLL_MS = 3_000;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(scriptDir, "../../fixtures/staging-knowledge/seed-memories.json");

function fail(message) {
  console.error(`staging-knowledge: ERROR: ${message}`);
  process.exitCode = 1;
}

function usage() {
  return `Usage: node scripts/staging-knowledge/seed-and-verify.mjs [--verify-only | --seed-only]

Seeds fixtures/staging-knowledge/seed-memories.json into the staging server and
verifies every record is discoverable via POST /engram/v1/memories/search.

Required environment:
  REMNIC_STAGING_URL    staging server base URL
  REMNIC_STAGING_TOKEN  bearer token with memory_store + memory_search access

Options:
  --verify-only  skip seeding; only confirm seed data is present and queryable
  --seed-only    seed without verifying (verify later, after indexing catches up)`;
}

async function loadFixture() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(fixturePath, "utf8"));
  } catch {
    throw new Error(`fixture ${fixturePath} is not valid JSON`);
  }
  const result = StagingKnowledgeSeedFixtureSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`fixture invalid: ${issue.path.join(".")}: ${issue.message}`);
  }
  return result.data.records;
}

function parseJson(rawBody, label, status) {
  try {
    return JSON.parse(rawBody);
  } catch {
    throw new Error(`${label} returned non-JSON data (HTTP ${status})`);
  }
}

async function requestJson(url, init, acceptedStatuses, label) {
  const response = await fetch(url, init);
  const rawBody = await response.text();
  const parsed = parseJson(rawBody, label, response.status);
  if (!acceptedStatuses.includes(response.status)) {
    const errorBody = ErrorBodySchema.safeParse(parsed);
    const code = errorBody.success && errorBody.data.code ? ` (${errorBody.data.code})` : "";
    throw new Error(`${label} returned HTTP ${response.status}${code}`);
  }
  return parsed;
}

function headers(token) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function seed(baseUrl, token, record) {
  const parsed = await requestJson(
    `${baseUrl}/engram/v1/memories`,
    {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({
        schemaVersion: 1,
        idempotencyKey: `staging-knowledge-${record.fixtureId}`,
        content: record.content,
        category: record.category,
        namespace: record.namespace,
        tags: ["staging-knowledge-seed"],
        sourceReason: "staging-knowledge-seed",
      }),
    },
    [200, 201],
    `seed ${record.fixtureId}`,
  );
  const result = MemoryStoreWriteResponseSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`seed ${record.fixtureId} response is missing memoryId`);
  }
  return { memoryId: result.data.memoryId, duplicate: result.data.status === "duplicate" };
}

async function search(baseUrl, token, record) {
  const parsed = await requestJson(
    `${baseUrl}/engram/v1/memories/search`,
    {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ query: record.query, namespace: record.namespace, maxResults: 25 }),
    },
    [200],
    `search "${record.query}"`,
  );
  const result = MemorySearchResponseSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`search "${record.query}" response is missing a results array`);
  }
  return result.data.results;
}

function isHit(record, result) {
  const snippet = result.snippet.toLowerCase();
  const namespaceOk = result.namespace === undefined || result.namespace === record.namespace;
  return namespaceOk && snippet.includes(record.expect.toLowerCase());
}

async function verify(baseUrl, token, record, deadlineMs) {
  while (Date.now() < deadlineMs) {
    const results = await search(baseUrl, token, record);
    if (results.some((result) => isHit(record, result))) return true;
    await new Promise((resolve) => setTimeout(resolve, VERIFY_POLL_MS));
  }
  return false;
}

async function main() {
  const verifyOnly = process.argv.includes("--verify-only");
  const seedOnly = process.argv.includes("--seed-only");
  if (process.argv.includes("--help")) {
    console.log(usage());
    return;
  }
  if (verifyOnly && seedOnly) {
    fail("--verify-only and --seed-only are mutually exclusive.");
    return;
  }

  const baseUrl = (process.env.REMNIC_STAGING_URL ?? "").replace(/\/+$/, "");
  const token = process.env.REMNIC_STAGING_TOKEN ?? "";
  if (!baseUrl || !token) {
    fail("REMNIC_STAGING_URL and REMNIC_STAGING_TOKEN must both be set.\n\n" + usage());
    return;
  }

  let records;
  try {
    records = await loadFixture();
  } catch (error) {
    fail(error.message);
    return;
  }

  const namespaces = [...new Set(records.map((record) => record.namespace))];
  console.log(`staging-knowledge: ${records.length} records across ${namespaces.length} scopes (${namespaces.join(", ")})`);

  if (!verifyOnly) {
    let duplicates = 0;
    for (const record of records) {
      try {
        const result = await seed(baseUrl, token, record);
        if (result.duplicate) duplicates += 1;
      } catch (error) {
        fail(`seeding failed: ${error.message}`);
        return;
      }
    }
    console.log(`staging-knowledge: seeded ${records.length} records (${duplicates} already present, replayed idempotently)`);
  }

  if (seedOnly) {
    console.log("staging-knowledge: OK — seed complete (--seed-only; verification skipped)");
    return;
  }

  const deadlineMs = Date.now() + VERIFY_DEADLINE_MS;
  for (const namespace of namespaces) {
    const scoped = records.filter((record) => record.namespace === namespace);
    const missing = [];
    for (const record of scoped) {
      let found = false;
      try {
        found = await verify(baseUrl, token, record, deadlineMs);
      } catch (error) {
        fail(`verification error: ${error.message}`);
        return;
      }
      if (!found) missing.push(record.fixtureId);
    }
    if (missing.length > 0) {
      fail(
        `scope ${namespace}: ${missing.length}/${scoped.length} records not discoverable via memory search after ${
          VERIFY_DEADLINE_MS / 1000
        }s (missing: ${missing.join(", ")})`,
      );
      return;
    }
    console.log(`staging-knowledge: scope ${namespace}: ${scoped.length}/${scoped.length} records present and queryable`);
  }

  console.log("staging-knowledge: OK — seed data is present and queryable in every repo scope");
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
