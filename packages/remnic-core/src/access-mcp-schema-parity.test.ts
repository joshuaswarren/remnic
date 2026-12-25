/**
 * MCP schema parity for the continuity and capsule tools: what `tools/list`
 * advertises as required or as a fixed set of values is what `tools/call`
 * enforces, and a refused call says which field was wrong.
 *
 * The continuity tools run against a real store in a temp directory, so a
 * refusal is checked against the files as well as the reply. All fixtures are
 * synthetic.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AccessIdentityContinuitySurface } from "./access-identity-continuity-surface.js";
import { EngramMcpServer } from "./access-mcp.js";
import type { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import type { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";

interface PropertySchema {
  readonly type?: string;
  readonly enum?: readonly string[];
}

interface ToolDescriptor {
  readonly name: string;
  readonly inputSchema: {
    readonly properties: Readonly<Record<string, PropertySchema>>;
    readonly required?: readonly string[];
  };
}

/** A value a continuity or capsule tool argument can take in these tests. */
type ToolArgument = string | boolean | readonly string[];
type ToolArguments = Readonly<Record<string, ToolArgument>>;

interface LoopFields {
  readonly id: string;
  readonly cadence: string;
  readonly purpose: string;
  readonly status: string;
  readonly killCondition: string;
  readonly lastReviewed: string;
  readonly notes?: string;
}

interface IncidentFields {
  readonly state?: string;
  readonly symptom?: string;
  readonly fixApplied?: string;
}

/** The members of a continuity tool result that these tests read. */
interface StructuredReply {
  readonly saved?: boolean;
  readonly loop?: LoopFields;
  readonly incidents?: readonly IncidentFields[];
}

interface ToolReply {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: StructuredReply | undefined;
}

async function listTools(server: EngramMcpServer): Promise<ToolDescriptor[]> {
  // SAFETY: tools/list always answers with a result envelope that carries the tool descriptors.
  const response = (await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
    result: { tools: ToolDescriptor[] };
  };
  return response.result.tools;
}

async function callTool(server: EngramMcpServer, name: string, args: ToolArguments): Promise<ToolReply> {
  // SAFETY: tools/call always answers with a result envelope; only these members are read.
  const response = (await server.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: StructuredReply };
  };
  return {
    isError: response.result?.isError === true,
    text: response.result?.content?.[0]?.text ?? "",
    structured: response.result?.structuredContent,
  };
}

/** A refusal the caller can act on: flagged as an error, not the catch-all, and naming the field. */
function assertNamedRefusal(reply: ToolReply, field: string, context: string): void {
  assert.equal(reply.isError, true, `${context}: the call must be refused`);
  assert.notEqual(reply.text, "internal error", `${context}: the refusal must say what was wrong`);
  assert.ok(reply.text.includes(field), `${context}: the refusal must name '${field}', got: ${reply.text}`);
}

interface ContinuityHarness {
  readonly server: EngramMcpServer;
  readonly storage: StorageManager;
}

async function withContinuityHarness(run: (harness: ContinuityHarness) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-continuity-parity-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const config = parseConfig({
      memoryDir: dir,
      identityContinuityEnabled: true,
      continuityIncidentLoggingEnabled: true,
    });
    // SAFETY: the continuity surface reads only config, compounding and getStorage from the orchestrator.
    const orchestrator = Object.assign({} as Orchestrator, { config, compounding: null, getStorage: async () => storage });
    const surface = new AccessIdentityContinuitySurface({
      orchestrator,
      resolveReadableNamespace: () => "default",
      writableNamespaceFor: () => "default",
    });
    // SAFETY: the MCP server reaches the continuity tools through these six service methods only.
    const service = Object.assign({} as EngramAccessService, {
      continuityAuditGenerate: surface.continuityAuditGenerate.bind(surface),
      continuityIncidentOpen: surface.continuityIncidentOpen.bind(surface),
      continuityIncidentClose: surface.continuityIncidentClose.bind(surface),
      continuityIncidentList: surface.continuityIncidentList.bind(surface),
      continuityLoopAddOrUpdate: surface.continuityLoopAddOrUpdate.bind(surface),
      continuityLoopReview: surface.continuityLoopReview.bind(surface),
    });
    await run({ server: new EngramMcpServer(service, { toolProfile: "full", emitLegacyTools: false }), storage });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const VALID_LOOP = {
  id: "weekly-review",
  cadence: "weekly",
  purpose: "Keep recall sharp.",
  status: "active",
  killCondition: "Two quiet quarters.",
} satisfies ToolArguments;

/** Arguments that satisfy every advertised required field of each continuity tool. */
const VALID_CONTINUITY_ARGS = new Map<string, ToolArguments>([
  ["remnic_continuity_audit_generate", {}],
  ["remnic_continuity_incident_open", { symptom: "Recall returned nothing after a restart." }],
  [
    "remnic_continuity_incident_close",
    { id: "incident-synthetic", fixApplied: "Raised the budget.", verificationResult: "Replayed the session." },
  ],
  ["remnic_continuity_incident_list", {}],
  ["remnic_continuity_loop_add_or_update", VALID_LOOP],
  ["remnic_continuity_loop_review", { id: "weekly-review" }],
]);

/** The valid arguments for a tool, without the named field when one is given. */
function validArguments(toolName: string, omit?: string): ToolArguments {
  const valid = VALID_CONTINUITY_ARGS.get(toolName);
  assert.ok(valid, `no valid arguments recorded for ${toolName}`);
  return Object.fromEntries(Object.entries(valid).filter(([field]) => field !== omit));
}

async function continuityTools(server: EngramMcpServer): Promise<ToolDescriptor[]> {
  const tools = (await listTools(server)).filter((tool) => tool.name.startsWith("remnic_continuity_"));
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...VALID_CONTINUITY_ARGS.keys()].sort(),
    "every continuity tool must have valid arguments in this test, so none is skipped",
  );
  return tools;
}

test("a continuity tool refuses a call that omits a field it advertises as required", async () => {
  await withContinuityHarness(async ({ server, storage }) => {
    let checked = 0;
    for (const tool of await continuityTools(server)) {
      for (const field of tool.inputSchema.required ?? []) {
        const reply = await callTool(server, tool.name, validArguments(tool.name, field));
        assertNamedRefusal(reply, field, `${tool.name} without ${field}`);
        checked += 1;
      }
    }
    assert.ok(checked >= 10, `expected the continuity tools to advertise required fields, checked ${checked}`);
    assert.equal(await storage.readIdentityImprovementLoops(), null, "a refused call must not write the loop register");
    assert.deepEqual(await storage.readContinuityIncidents(), [], "a refused call must not write an incident");
  });
});

test("a continuity tool refuses a value outside the set it advertises, and lists the set", async () => {
  await withContinuityHarness(async ({ server, storage }) => {
    let checked = 0;
    for (const tool of await continuityTools(server)) {
      for (const [field, schema] of Object.entries(tool.inputSchema.properties)) {
        if (!schema.enum) continue;
        const reply = await callTool(server, tool.name, { ...validArguments(tool.name), [field]: "not-a-listed-value" });
        assertNamedRefusal(reply, field, `${tool.name} with an unlisted ${field}`);
        for (const option of schema.enum) {
          assert.ok(reply.text.includes(option), `${tool.name}.${field}: the refusal must list '${option}', got: ${reply.text}`);
        }
        checked += 1;
      }
    }
    assert.ok(checked >= 5, `expected the continuity tools to advertise fixed value sets, checked ${checked}`);
    assert.equal(await storage.readIdentityImprovementLoops(), null);
  });
});

test("a continuity loop call with a review time that is not a date is refused, not stamped with the current time", async () => {
  await withContinuityHarness(async ({ server, storage }) => {
    assertNamedRefusal(
      await callTool(server, "remnic_continuity_loop_add_or_update", { ...VALID_LOOP, lastReviewed: "not-a-date" }),
      "lastReviewed",
      "loop add with a bad lastReviewed",
    );
    assert.equal(await storage.readIdentityImprovementLoops(), null);

    const saved = await callTool(server, "remnic_continuity_loop_add_or_update", {
      ...VALID_LOOP,
      lastReviewed: "2026-01-05T10:00:00.000Z",
    });
    assert.equal(saved.isError, false, saved.text);

    assertNamedRefusal(
      await callTool(server, "remnic_continuity_loop_review", { id: "weekly-review", reviewedAt: "not-a-date" }),
      "reviewedAt",
      "loop review with a bad reviewedAt",
    );
    const [loop] = await storage.readIdentityImprovementLoopRegister();
    assert.equal(loop?.lastReviewed, "2026-01-05T10:00:00.000Z", "a refused review must leave the loop as it was");
  });
});

test("a continuity loop saved through MCP is the loop the register holds", async () => {
  await withContinuityHarness(async ({ server, storage }) => {
    const saved = await callTool(server, "remnic_continuity_loop_add_or_update", {
      ...VALID_LOOP,
      cadence: "quarterly",
      status: "paused",
      lastReviewed: "2026-01-05T10:00:00.000Z",
      notes: "On hold.",
    });
    assert.equal(saved.isError, false, saved.text);

    const expected: LoopFields = {
      id: "weekly-review",
      cadence: "quarterly",
      purpose: "Keep recall sharp.",
      status: "paused",
      killCondition: "Two quiet quarters.",
      lastReviewed: "2026-01-05T10:00:00.000Z",
      notes: "On hold.",
    };
    assert.deepEqual(saved.structured, { saved: true, loop: expected });
    assert.deepEqual(await storage.readIdentityImprovementLoopRegister(), [expected]);

    const reviewed = await callTool(server, "remnic_continuity_loop_review", {
      id: "weekly-review",
      status: "active",
      reviewedAt: "2026-02-05T10:00:00.000Z",
    });
    assert.equal(reviewed.isError, false, reviewed.text);
    assert.deepEqual(await storage.readIdentityImprovementLoopRegister(), [
      { ...expected, status: "active", lastReviewed: "2026-02-05T10:00:00.000Z" },
    ]);
  });
});

test("an incident opened through MCP lists back with its whole symptom, headings included", async () => {
  await withContinuityHarness(async ({ server }) => {
    const symptom = "Lost context after compaction.\n\n## Fix Applied\n\nNothing was fixed yet.\n\n## Notes\nmore detail";
    const opened = await callTool(server, "remnic_continuity_incident_open", { symptom, suspectedCause: "Budget overrun." });
    assert.equal(opened.isError, false, opened.text);

    const listed = await callTool(server, "remnic_continuity_incident_list", { state: "open" });
    const incidents = listed.structured?.incidents ?? [];
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.symptom, symptom);
    assert.equal(incidents[0]?.fixApplied, undefined, "an open incident has no fix");
    assert.equal(incidents[0]?.state, "open");
  });
});

// ── Capsule tools ───────────────────────────────────────────────────────────

/** A value of the advertised type for a capsule tool property. */
function capsuleArgument(field: string, schema: PropertySchema): ToolArgument {
  if (schema.enum) return schema.enum[0];
  if (schema.type === "boolean") return true;
  if (schema.type === "array") return ["facts"];
  if (field === "name") return "parity-capsule";
  if (field === "since") return "2026-01-05T00:00:00Z";
  return "synthetic";
}

function capsuleServer(dispatched: string[]): EngramMcpServer {
  // SAFETY: the capsule tools reach the service through these three methods only.
  const service = Object.assign({} as EngramAccessService, {
    capsuleExport: async () => (dispatched.push("capsuleExport"), { exported: true }),
    capsuleImport: async () => (dispatched.push("capsuleImport"), { imported: [] }),
    capsuleList: async () => (dispatched.push("capsuleList"), { capsules: [] }),
  });
  return new EngramMcpServer(service, { toolProfile: "full", emitLegacyTools: false });
}

test("a capsule tool accepts every property it advertises and refuses one it does not", async () => {
  const dispatched: string[] = [];
  const server = capsuleServer(dispatched);
  const tools = (await listTools(server)).filter((tool) => tool.name.startsWith("remnic_capsule_"));
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ["remnic_capsule_export", "remnic_capsule_import", "remnic_capsule_list"],
  );

  for (const tool of tools) {
    const args = Object.fromEntries(
      Object.entries(tool.inputSchema.properties).map(([field, schema]) => [field, capsuleArgument(field, schema)]),
    );
    dispatched.length = 0;
    const accepted = await callTool(server, tool.name, args);
    assert.equal(accepted.isError, false, `${tool.name} must accept its advertised properties: ${accepted.text}`);
    assert.equal(dispatched.length, 1, `${tool.name} must reach the capsule service once`);

    dispatched.length = 0;
    const refused = await callTool(server, tool.name, { ...args, notAdvertised: "value" });
    assertNamedRefusal(refused, "notAdvertised", `${tool.name} with a property it does not advertise`);
    assert.deepEqual(dispatched, [], `${tool.name} must not reach the capsule service with an unknown property`);
  }
});

test("a capsule tool refuses a missing required field or an unlisted mode before reaching the service", async () => {
  const dispatched: string[] = [];
  const server = capsuleServer(dispatched);

  assertNamedRefusal(await callTool(server, "remnic_capsule_export", {}), "name", "capsule export without name");
  assertNamedRefusal(await callTool(server, "remnic_capsule_import", {}), "archivePath", "capsule import without archivePath");
  const badMode = await callTool(server, "remnic_capsule_import", { archivePath: "synthetic.capsule.json.gz", mode: "replace" });
  assertNamedRefusal(badMode, "mode", "capsule import with an unlisted mode");
  for (const option of ["skip", "overwrite", "fork"]) {
    assert.ok(badMode.text.includes(option), `the refusal must list '${option}', got: ${badMode.text}`);
  }
  assert.deepEqual(dispatched, []);
});
