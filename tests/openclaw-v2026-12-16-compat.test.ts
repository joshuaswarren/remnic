import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dirname, "..");
const RELEASE = path.join(ROOT, "fixtures/openclaw/v2026.12.16");
const LOCAL_SDK = path.join(ROOT, "src/openclaw-plugin-sdk.d.ts");

function source(relative: string) {
  return ts.createSourceFile(relative, fs.readFileSync(relative, "utf8"), ts.ScriptTarget.Latest, true);
}

function fields(file: string, name: string) {
  const declarations: Array<ts.InterfaceDeclaration | ts.TypeAliasDeclaration> = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name) {
      declarations.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source(file));
  assert.equal(declarations.length, 1, `${name} missing or duplicated in ${path.basename(file)}`);
  const result = new Map<string, string | undefined>();
  const collect = (type: ts.Node): void => {
    if (ts.isTypeLiteralNode(type) || ts.isInterfaceDeclaration(type)) {
      for (const member of type.members.filter(ts.isPropertySignature)) {
        result.set(member.name.getText(), member.type?.getText());
      }
    } else if (ts.isIntersectionTypeNode(type)) {
      type.types.forEach(collect);
    }
  };
  collect(ts.isTypeAliasDeclaration(declarations[0]) ? declarations[0].type : declarations[0]);
  return result;
}

test("OpenClaw 2026.12.16 source SDK matches the reviewed registrar, hook and manifest contracts", (t) => {
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(RELEASE, "upstream.json"), "utf8")), {
    version: "2026.12.16",
    commit: "012a4574c4f1eb233ebdcdf75fc0b4fcd9786c76",
  });
  const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-openclaw-sdk-"));
  t.after(() => fs.rmSync(packageRoot, { recursive: true, force: true }));
  const plugins = path.join(packageRoot, "src/plugins");
  fs.mkdirSync(plugins, { recursive: true });
  for (const fixture of fs.readdirSync(path.join(RELEASE, "src/plugins"))) {
    fs.copyFileSync(path.join(RELEASE, "src/plugins", fixture), path.join(plugins, fixture.slice(0, -4)));
  }
  const checked = spawnSync(process.execPath, [
    "scripts/check-openclaw-sdk-surface.mjs", "--require", "--package-root", packageRoot,
    "--expected", path.join(RELEASE, "sdk-surface.json"),
  ], { cwd: ROOT, encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
});

test("OpenClaw 2026.12.16 required prompt and observation fields stay assignable to the adapter", () => {
  const cases = [
    ["hook-before-agent-start.types.ts", "PluginHookBeforePromptBuildEvent", ["prompt", "messages"]],
    ["hook-agent-finalize.types.ts", "PluginHookAgentEndEvent", ["messages", "success"]],
  ] as const;
  for (const [file, name, required] of cases) {
    const upstream = fields(path.join(RELEASE, "src/plugins", `${file}.txt`), name);
    const local = fields(LOCAL_SDK, name);
    for (const field of required) {
      assert.ok(local.has(field), `${name}.${field} must remain in the adapter SDK`);
      assert.equal(upstream.get(field), local.get(field), `${name}.${field} type must stay assignable`);
    }
  }
  const upstreamResult = fields(
    path.join(RELEASE, "src/plugins/hook-before-agent-start.types.ts.txt"),
    "PluginHookBeforePromptBuildResult",
  );
  assert.ok(upstreamResult.has("prependSystemContext"));
  const context = fields(path.join(RELEASE, "src/plugins/hook-agent-context.types.ts.txt"), "PluginHookAgentContext");
  const localContext = fields(LOCAL_SDK, "PluginHookAgentContext");
  for (const field of ["agentId", "sessionKey", "sessionId", "workspaceDir", "channelId"]) {
    assert.equal(context.get(field), localContext.get(field), `PluginHookAgentContext.${field} type must stay assignable`);
  }
});

test("OpenClaw 2026.12.16 manifest and hook options accept the adapter's schema and bounded hooks", () => {
  const require = createRequire(import.meta.url);
  const Ajv = require("ajv").default;
  const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
  for (const manifestPath of [
    "openclaw.plugin.json",
    "packages/plugin-openclaw/openclaw.plugin.json",
    "packages/shim-openclaw-engram/openclaw.plugin.json",
  ]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, manifestPath), "utf8"));
    const validator = ajv.compile(manifest.configSchema);
    const properties = manifest.configSchema.properties ?? {};
    for (const [key, property] of Object.entries(properties)) {
      if (!property || typeof property !== "object" || !("default" in property)) continue;
      const { default: value, ...subschema } = property;
      assert.equal(ajv.validate(subschema, value), true, `${manifestPath} default ${key} must satisfy its schema`);
    }
    assert.equal(validator({}), true, `${manifestPath} empty config must satisfy its JSON Schema`);
    assert.equal(validator({ notAPluginOption: true }), false, `${manifestPath} must reject unknown options`);
    assert.equal(manifest.configSchema.type, "object");
    assert.equal(manifest.configSchema.additionalProperties, false);
  }
  const options = fields(
    path.join(RELEASE, "src/plugins/hook-types.ts.txt"), "PluginHookRegistrationOptions",
  );
  assert.equal(options.get("timeoutMs"), "number");
  const surface = JSON.parse(fs.readFileSync(path.join(RELEASE, "sdk-surface.json"), "utf8"));
  assert.ok(surface.hooks.includes("before_channel_ingress"));
  for (const hook of ["before_prompt_build", "agent_end", "before_reset", "subagent_spawned", "subagent_ended"]) {
    assert.match(fs.readFileSync(path.join(RELEASE, "src/plugins/hook-types.ts.txt"), "utf8"), new RegExp(`\\b${hook}:`));
  }
});
