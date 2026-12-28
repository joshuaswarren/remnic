import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  OAuthClientInformationFullSchema,
  type OAuthClientMetadata,
  OAuthErrorResponseSchema,
  OAuthMetadataSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { openBetterSqlite3 } from "@remnic/core/runtime/better-sqlite";

import {
  EngramAccessHttpServer,
  type EngramAccessService,
  generateToken,
  getAllValidTokenEntriesCached,
  isOAuthConnector,
  revokeToken,
} from "@remnic/core";
import { DynamicClientRegistry } from "./oauth-clients.js";
import {
  buildOAuthRequestHandler,
  oauthConnectorIdForRedirect,
  OAuthState,
  parseOAuthConfig,
  applyOAuthEnvOverrides,
  type OAuthConfigInput,
  type ParsedOAuthConfig,
} from "./oauth.js";

const OPERATOR_TOKEN = "operator-test-token";
const CLIENT_ID = "remnic-chatgpt-test";
const CLIENT_SECRET = "s3cret-e2e-value";
const REDIRECT_URI = "https://chatgpt.com/connector/oauth/cb_test123";
const DEFAULT_REDIRECT_URI = REDIRECT_URI;
const CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const OTHER_REDIRECT_URI = "https://example.com/oauth/callback";

/** Reserve a free TCP port so the issuer URL can be fixed before start. */
async function reserveFreePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    if (address && typeof address === "object") {
      const { port } = address;
      probe.close(() => resolve(port));
    } else {
      probe.close(() => reject(new Error("no address")));
    }
  });
  return promise;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

// Signature-faithful minimal service stub: only health() is exercised by
// these tests (scope-policy checks against a REST route).
const serviceStub = {
  health: async () => ({
    ok: true as const,
    memoryDir: "/tmp/remnic-oauth-test",
    namespacesEnabled: false,
    defaultNamespace: "default",
    searchBackend: "recent",
    qmdEnabled: false,
    qmd: {
      enabled: false,
      active: false,
      degraded: false,
      mode: "disabled" as const,
      collection: "",
      collectionState: "skipped" as const,
      installedVersion: null,
      supportedVersion: null,
      supported: null,
      upgradeAvailable: null,
      doctorAvailable: null,
      debugStatus: "disabled",
      pendingEmbeddings: null,
      oldestPendingAgeMs: null,
      embeddingBacklogThreshold: 1000,
    },
    nativeKnowledgeEnabled: false,
    projectionAvailable: false,
    extraction: {
      lastExtractionAt: null,
      bufferedSessionCount: 0,
      pendingTurnCount: 0,
      oldestBufferedTurnAgeMs: null,
      degraded: false,
      degradedReason: null,
      watermarkScope: "aggregate",
    },
    corpus: [],
      corpusComplete: true,
    bufferIngress: {
      totals: {
        accepted: { turns: 0, chars: 0 },
        acceptedExactDuplicate: { turns: 0, chars: 0 },
        filtered: { turns: 0, chars: 0 },
        refused: { turns: 0, chars: 0 },
      },
      hours: [],
    },
    replica: { enabled: false, pending: false, polledAt: null, peers: [] },
  }),
} satisfies Pick<EngramAccessService, "health">;

interface Harness {
  issuer: string;
  tokensPath: string;
  server: EngramAccessHttpServer;
  config: ParsedOAuthConfig;
  cleanup: () => Promise<void>;
}

/** Boot the access server with the OAuth facade wired exactly like startServer(). */
async function startHarness(
  overrides?: OAuthConfigInput,
  deps?: {
    tokensPath?: string;
    readiness?: () => { ready: boolean; warmupAttempts: number; lastError?: string | null };
  },
): Promise<Harness> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-oauth-"));
  const tokensPath = deps?.tokensPath ?? path.join(dir, "tokens.json");
  const port = await reserveFreePort();
  const issuer = `http://127.0.0.1:${port}`;
  const config = parseOAuthConfig({
    enabled: true,
    issuerUrl: issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    tokenEndpointAuthMethod: "client_secret_post",
    redirectUris: [REDIRECT_URI, CLAUDE_REDIRECT_URI, OTHER_REDIRECT_URI],
    ...overrides,
  });
  const server = new EngramAccessHttpServer({
    service: serviceStub as unknown as EngramAccessService,
    host: "127.0.0.1",
    port,
    authToken: OPERATOR_TOKEN,
    // Production wiring (startServer): one coherent entries snapshot +
    // chatgpt-connector tokens pinned to /mcp.
    authTokenEntriesGetter: () => getAllValidTokenEntriesCached(tokensPath),
    tokenPathPolicy: (connector, pathname) => !isOAuthConnector(connector) || pathname === "/mcp",
    readiness: deps?.readiness,
    mcpSessionStorePath: path.join(path.dirname(tokensPath), "mcp-sessions.json"),
    adminConsoleEnabled: false,
    externalRequestHandler: buildOAuthRequestHandler(config, { tokensPath, readiness: deps?.readiness }),
    resourceMetadataUrl: `${issuer}/.well-known/oauth-protected-resource/mcp`,
  });
  await server.start();
  return {
    issuer,
    tokensPath,
    server,
    config,
    cleanup: async () => {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Run the authorize → approve → token exchange flow, returning the token response. */
async function completeOAuthFlowDetailed(
  h: Harness,
  opts?: {
    resource?: string;
    redirectUri?: string;
    expectPrefix?: RegExp;
    client?: { client_id: string; client_secret?: string };
  },
): Promise<{ access_token: string; refresh_token?: string; token_type: string }> {
  const client = opts?.client ?? { client_id: CLIENT_ID, client_secret: CLIENT_SECRET };
  const REDIRECT_URI = opts?.redirectUri ?? DEFAULT_REDIRECT_URI;
  const { verifier, challenge } = pkcePair();
  const authorizeUrl = new URL("/authorize", h.issuer);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", client.client_id);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", "state-xyz");
  if (opts?.resource) authorizeUrl.searchParams.set("resource", opts.resource);

  const page = await fetch(authorizeUrl);
  assert.equal(page.status, 200, "authorize must render the approval page");
  const html = await page.text();
  assert.match(html, /remnic oauth approve/, "page must show the CLI approval command");
  assert.doesNotMatch(html, /password|client_secret|bearer/i, "page must never ask for credentials");

  // Operator lists pending and approves via the operator-only endpoint.
  const pendingResp = await fetch(`${h.issuer}/oauth/pending`, {
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
  });
  assert.equal(pendingResp.status, 200);
  const pendingBody = (await pendingResp.json()) as {
    pending: Array<{ ref: string; clientId: string; redirectUri: string }>;
  };
  assert.equal(pendingBody.pending.length >= 1, true, "authorize must create a pending txn");
  const txn = pendingBody.pending[pendingBody.pending.length - 1];
  assert.ok(txn);
  assert.equal(txn.clientId, client.client_id);
  assert.equal(txn.redirectUri, REDIRECT_URI);

  const approveResp = await fetch(`${h.issuer}/oauth/pending/${txn.ref}/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
  });
  assert.equal(approveResp.status, 200);
  const approveBody = (await approveResp.json()) as { status: string; redirect: string };
  assert.equal(approveBody.status, "approved");
  const redirect = new URL(approveBody.redirect);
  assert.equal(`${redirect.origin}${redirect.pathname}`, REDIRECT_URI);
  assert.equal(redirect.searchParams.get("state"), "state-xyz");
  const code = redirect.searchParams.get("code");
  assert.ok(code, "redirect must carry the authorization code");

  // Public clients send only PKCE; confidential clients also post their secret.
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: client.client_id,
  });
  if (client.client_secret) body.set("client_secret", client.client_secret);
  if (opts?.resource) body.set("resource", opts.resource);
  const tokenResp = await fetch(`${h.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  assert.equal(tokenResp.status, 200, `token exchange must succeed: ${await tokenResp.clone().text()}`);
  const tokens = OAuthTokensSchema.parse(await tokenResp.json());
  assert.equal(tokens.token_type, "Bearer");
  assert.match(
    tokens.access_token,
    opts?.expectPrefix ?? /^remnic_cg_/,
    "access token must carry the linked app's connector prefix",
  );
  return tokens;
}

/** Run the authorize → approve → token exchange flow, returning the access token. */
async function completeOAuthFlow(
  h: Harness,
  opts?: { resource?: string; redirectUri?: string; expectPrefix?: RegExp },
): Promise<string> {
  return (await completeOAuthFlowDetailed(h, opts)).access_token;
}

async function mcpInitialize(h: Harness, accessToken: string): Promise<Response> {
  return fetch(`${h.issuer}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "oauth-test", version: "1.0" } },
    }),
  });
}

test("OAuth discovery documents are served unauthenticated and truthful", async () => {
  const h = await startHarness();
  try {
    for (const wellKnown of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const resp = await fetch(`${h.issuer}${wellKnown}`);
      assert.equal(resp.status, 200, `${wellKnown} must be public`);
      const body = (await resp.json()) as { resource: string; authorization_servers: string[] };
      assert.equal(body.resource, `${h.issuer}/mcp`);
      assert.deepEqual(body.authorization_servers, [`${h.issuer}/`]);
    }
    const asResp = await fetch(`${h.issuer}/.well-known/oauth-authorization-server`);
    assert.equal(asResp.status, 200);
    const asBody = (await asResp.json()) as Record<string, unknown>;
    assert.equal(asBody.authorization_endpoint, `${h.issuer}/authorize`);
    assert.equal(asBody.token_endpoint, `${h.issuer}/token`);
    assert.deepEqual(asBody.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(asBody.token_endpoint_auth_methods_supported, ["client_secret_post", "none"]);
    assert.deepEqual(asBody.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.equal(asBody.registration_endpoint, `${h.issuer}/register`);

    // 401 challenge advertises the resource metadata URL (RFC 9728).
    const unauth = await fetch(`${h.issuer}/mcp`, { method: "POST" });
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers.get("www-authenticate"),
      `Bearer resource_metadata="${h.issuer}/.well-known/oauth-protected-resource/mcp"`,
    );
  } finally {
    await h.cleanup();
  }
});

test("full OAuth flow: authorize → CLI-style approve → token → authenticated /mcp", async () => {
  const h = await startHarness();
  try {
    const accessToken = await completeOAuthFlow(h, { resource: `${h.issuer}/mcp` });

    // Minted token works on /mcp immediately (mint-then-use coherence).
    const init = await mcpInitialize(h, accessToken);
    assert.equal(init.status, 200);
    assert.ok(init.headers.get("mcp-session-id"), "initialize must assign an MCP session id");
    const initBody = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    assert.equal(initBody.result.protocolVersion, "2025-06-18");
    assert.equal(initBody.result.serverInfo.name, "remnic");

    // tools/list with the same token also works.
    const tools = await fetch(`${h.issuer}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(tools.status, 200);
    const toolsBody = (await tools.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(toolsBody.result.tools.length > 0, true);
  } finally {
    await h.cleanup();
  }
});

function exchangeRefreshToken(h: Harness, refreshToken: string, clientId = CLIENT_ID, clientSecret = CLIENT_SECRET) {
  return fetch(`${h.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
}

test("a busy refresh transaction returns retryable 503 without consuming the grant", async (t) => {
  const h = await startHarness();
  t.after(h.cleanup);
  const issued = await completeOAuthFlowDetailed(h);
  assert.ok(issued.refresh_token);
  const lock = openBetterSqlite3(`${h.tokensPath}-write-lock`);
  try {
    lock.exec("BEGIN IMMEDIATE");
    const busy = await exchangeRefreshToken(h, issued.refresh_token);
    assert.equal(busy.status, 503);
    assert.ok(busy.headers.get("retry-after"));
    assert.equal(OAuthErrorResponseSchema.parse(await busy.json()).error, "temporarily_unavailable");
  } finally {
    lock.close();
  }
  assert.equal((await exchangeRefreshToken(h, issued.refresh_token)).status, 200);
});

test("OAuth access/refresh tokens and MCP sessions survive a clean server restart", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "remnic-oauth-restart-"));
  const tokensPath = path.join(stateDir, "tokens.json");
  t.after(async () => rm(stateDir, { recursive: true, force: true }));

  const first = await startHarness(undefined, { tokensPath });
  t.after(first.cleanup);
  const issued = await completeOAuthFlowDetailed(first, {
    redirectUri: CLAUDE_REDIRECT_URI,
    expectPrefix: /^remnic_ca_/,
  });
  assert.ok(issued.refresh_token, "authorization-code exchange must issue a durable refresh token");
  const initial = await mcpInitialize(first, issued.access_token);
  assert.equal(initial.status, 200);
  assert.equal(
    (await mcpInitialize(first, issued.refresh_token)).status,
    401,
    "refresh tokens must never authenticate as MCP bearer tokens",
  );
  const sessionId = initial.headers.get("mcp-session-id");
  assert.ok(sessionId, "initialize must assign a session id before restart");
  await first.server.stop();

  const differentClient = await startHarness({ clientId: "replacement-client" }, { tokensPath });
  t.after(differentClient.cleanup);
  const rejected = await exchangeRefreshToken(differentClient, issued.refresh_token, "replacement-client");
  assert.equal(rejected.status, 400);
  assert.equal(OAuthErrorResponseSchema.parse(await rejected.json()).error, "invalid_grant");
  await differentClient.server.stop();

  const second = await startHarness(undefined, { tokensPath });
  t.after(second.cleanup);
  const reused = await fetch(`${second.issuer}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${issued.access_token}`,
      "content-type": "application/json",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(reused.status, 200, "access token and MCP session must remain valid across restart");

  const refresh = await exchangeRefreshToken(second, issued.refresh_token);
  assert.equal(refresh.status, 200, `refresh exchange must succeed: ${await refresh.clone().text()}`);
  const rotated = OAuthTokensSchema.parse(await refresh.json());
  assert.ok(rotated.refresh_token, "refresh exchange must rotate to another durable refresh token");
  assert.notEqual(rotated.refresh_token, issued.refresh_token);
  assert.equal((await mcpInitialize(second, rotated.access_token)).status, 200);
  const replayedRefresh = await exchangeRefreshToken(second, issued.refresh_token);
  assert.equal(replayedRefresh.status, 400, "a rotated refresh token must be single-use");
  await second.server.stop();

  const third = await startHarness(undefined, { tokensPath });
  t.after(third.cleanup);
  assert.equal(
    (await mcpInitialize(third, rotated.access_token)).status,
    200,
    "rotated access token must survive another restart",
  );
  const refreshAfterRestart = await exchangeRefreshToken(third, rotated.refresh_token);
  assert.equal(refreshAfterRestart.status, 200, "rotated refresh token must survive restart");
  const latest = OAuthTokensSchema.parse(await refreshAfterRestart.json());
  assert.ok(latest.refresh_token);
  assert.equal(revokeToken("claude-ai", tokensPath), true);
  const revoked = await exchangeRefreshToken(third, latest.refresh_token);
  assert.equal(revoked.status, 400);
  assert.equal(OAuthErrorResponseSchema.parse(await revoked.json()).error, "invalid_grant");
});

test("startup gate answers MCP with retryable 503 before bearer authentication", async () => {
  const h = await startHarness(undefined, {
    readiness: () => ({ ready: false, warmupAttempts: 1, lastError: "TimeoutError" }),
  });
  try {
    const oauthToken = generateToken("claude-ai", h.tokensPath).token;
    for (const token of [oauthToken, "not-a-real-token"]) {
      const response = await mcpInitialize(h, token);
      assert.equal(response.status, 503, "startup must never turn a transient unavailable state into a token-drop 401");
      assert.ok(response.headers.get("retry-after"), "startup 503 must carry Retry-After");
      assert.partialDeepStrictEqual(await response.json(), { code: "not_ready", error: "temporarily_unavailable" });
    }
    const tokenResponse = await fetch(`${h.issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "anything" }),
    });
    assert.equal(tokenResponse.status, 503, "token endpoint must defer refresh validation while startup is incomplete");
    assert.ok(tokenResponse.headers.get("retry-after"));
  } finally {
    await h.cleanup();
  }
});

test("token store reload failure answers retryable 503, never a token-drop 401", async () => {
  const h = await startHarness();
  try {
    const oauthToken = generateToken("claude-ai", h.tokensPath).token;
    await writeFile(h.tokensPath, "{not-json", "utf8");
    const response = await mcpInitialize(h, oauthToken);
    assert.equal(response.status, 503);
    assert.ok(response.headers.get("retry-after"), "token-store 503 must carry Retry-After");
    assert.partialDeepStrictEqual(await response.json(), {
      code: "token_store_unavailable", error: "temporarily_unavailable",
    });
    const tokenResponse = await fetch(`${h.issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: oauthToken }),
    });
    assert.equal(tokenResponse.status, 503, "token endpoint must not turn token-store failure into a terminal OAuth error");
    assert.ok(tokenResponse.headers.get("retry-after"));
    const tokenBody = OAuthErrorResponseSchema.parse(await tokenResponse.json());
    assert.equal(tokenBody.error, "temporarily_unavailable");
  } finally {
    await h.cleanup();
  }
});

test("scope policy: chatgpt token is /mcp-only; operator and other connectors keep access", async () => {
  const h = await startHarness();
  try {
    const accessToken = await completeOAuthFlow(h);

    // ChatGPT token: /mcp works, everything else is denied.
    assert.equal((await mcpInitialize(h, accessToken)).status, 200);
    for (const denied of ["/engram/v1/health", "/engram/v1/adapters"]) {
      const resp = await fetch(`${h.issuer}${denied}`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      assert.equal(resp.status, 401, `chatgpt token must be denied on ${denied}`);
    }
    // Including the OAuth operator endpoints — it cannot approve its own pendings.
    const pendingWithChatGpt = await fetch(`${h.issuer}/oauth/pending`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(pendingWithChatGpt.status, 401);

    // Static operator token: full REST access.
    const opHealth = await fetch(`${h.issuer}/engram/v1/health`, {
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    assert.equal(opHealth.status, 200);
    const opHealthBody = (await opHealth.json()) as { ok?: boolean };
    assert.equal(opHealthBody.ok, true);

    // Ordinary connector token (same store): unrestricted, as before OAuth.
    const codexEntry = generateToken("codex", h.tokensPath);
    const codexHealth = await fetch(`${h.issuer}/engram/v1/health`, {
      headers: { authorization: `Bearer ${codexEntry.token}` },
    });
    assert.equal(codexHealth.status, 200, "non-chatgpt connector tokens keep full access");

    // Revoke-immediately-use: revoking the chatgpt connector kills the token.
    assert.equal(revokeToken("chatgpt", h.tokensPath), true);
    assert.equal((await mcpInitialize(h, accessToken)).status, 401, "revoked token must be rejected");
  } finally {
    await h.cleanup();
  }
});

test("re-linking rotates the chatgpt token: old token stops working", async () => {
  const h = await startHarness();
  try {
    const first = await completeOAuthFlow(h);
    assert.equal((await mcpInitialize(h, first)).status, 200);
    const second = await completeOAuthFlow(h);
    assert.notEqual(second, first);
    assert.equal((await mcpInitialize(h, second)).status, 200);
    assert.equal((await mcpInitialize(h, first)).status, 401, "rotation must invalidate the old token");
  } finally {
    await h.cleanup();
  }
});

test("per-app tokens: linking Claude never revokes ChatGPT's token, and vice versa", async () => {
  const h = await startHarness();
  try {
    const chatgpt1 = await completeOAuthFlow(h);
    const claude1 = await completeOAuthFlow(h, {
      redirectUri: CLAUDE_REDIRECT_URI,
      expectPrefix: /^remnic_ca_/,
    });
    assert.equal((await mcpInitialize(h, chatgpt1)).status, 200, "Claude link must not revoke ChatGPT");
    assert.equal((await mcpInitialize(h, claude1)).status, 200);

    // Re-linking ChatGPT rotates only ChatGPT's token.
    const chatgpt2 = await completeOAuthFlow(h);
    assert.equal((await mcpInitialize(h, chatgpt1)).status, 401, "ChatGPT re-link rotates its own token");
    assert.equal((await mcpInitialize(h, chatgpt2)).status, 200);
    assert.equal((await mcpInitialize(h, claude1)).status, 200, "ChatGPT re-link must not revoke Claude");

    // Re-linking Claude rotates only Claude's token.
    const claude2 = await completeOAuthFlow(h, {
      redirectUri: CLAUDE_REDIRECT_URI,
      expectPrefix: /^remnic_ca_/,
    });
    assert.equal((await mcpInitialize(h, claude1)).status, 401, "Claude re-link rotates its own token");
    assert.equal((await mcpInitialize(h, claude2)).status, 200);
    assert.equal((await mcpInitialize(h, chatgpt2)).status, 200, "Claude re-link must not revoke ChatGPT");

    // Claude's token is pinned to /mcp exactly like ChatGPT's.
    for (const denied of ["/engram/v1/health", "/oauth/pending"]) {
      const resp = await fetch(`${h.issuer}${denied}`, { headers: { authorization: `Bearer ${claude2}` } });
      assert.equal(resp.status, 401, `claude-ai token must be denied on ${denied}`);
    }
    const connectors = getAllValidTokenEntriesCached(h.tokensPath).map((e) => e.connector).sort();
    assert.deepEqual(connectors, ["chatgpt", "claude-ai"]);

    // A third app on another host gets its own /mcp-pinned token and
    // rotates neither ChatGPT nor Claude.
    const other = await completeOAuthFlow(h, { redirectUri: OTHER_REDIRECT_URI, expectPrefix: /^remnic_oa_/ });
    assert.equal((await mcpInitialize(h, other)).status, 200);
    assert.equal((await mcpInitialize(h, chatgpt2)).status, 200);
    assert.equal((await mcpInitialize(h, claude2)).status, 200);
    const otherHealth = await fetch(`${h.issuer}/engram/v1/health`, { headers: { authorization: `Bearer ${other}` } });
    assert.equal(otherHealth.status, 401, "fallback-app token must be /mcp-only");
  } finally {
    await h.cleanup();
  }
});

test("oauthConnectorIdForRedirect maps hosts to per-app connector ids", () => {
  assert.equal(oauthConnectorIdForRedirect("https://chatgpt.com/connector/oauth/abc"), "chatgpt");
  assert.equal(oauthConnectorIdForRedirect("https://claude.ai/api/mcp/auth_callback"), "claude-ai");
  assert.equal(oauthConnectorIdForRedirect("https://claude.com/api/mcp/auth_callback"), "claude-ai");
  assert.equal(oauthConnectorIdForRedirect("https://evilclaude.ai/cb"), "oauth-app-https%3A%2F%2Fevilclaude.ai");
  assert.equal(oauthConnectorIdForRedirect("https://example.com/cb"), "oauth-app-https%3A%2F%2Fexample.com");
  assert.equal(oauthConnectorIdForRedirect("https://other.example.org/cb"), "oauth-app-https%3A%2F%2Fother.example.org");
  assert.equal(oauthConnectorIdForRedirect("not a url"), "oauth-app-unknown");
  for (const id of ["chatgpt", "claude-ai", "oauth-app-https%3A%2F%2Fexample.com"]) {
    assert.equal(isOAuthConnector(id), true);
  }
  assert.equal(isOAuthConnector("codex"), false);
});

test("oauthConnectorIdForRedirect keeps distinct fallback origins distinct", () => {
  // Scheme is part of the key: http and https on the same loopback
  // host and port are two connectors (the SDK admits http loopback and
  // custom schemes for public clients).
  assert.equal(
    oauthConnectorIdForRedirect("http://127.0.0.1:8765/cb"),
    "oauth-app-http%3A%2F%2F127.0.0.1%3A8765",
  );
  assert.notEqual(
    oauthConnectorIdForRedirect("http://127.0.0.1:8765/cb"),
    oauthConnectorIdForRedirect("https://127.0.0.1:8765/cb"),
  );
  // Custom native-app schemes get their own ids too.
  assert.equal(oauthConnectorIdForRedirect("myapp://callback"), "oauth-app-myapp%3A%2F%2Fcallback");
  // Port is part of the key: same host on two ports is two connectors.
  assert.equal(
    oauthConnectorIdForRedirect("https://app.example.com:8443/cb"),
    "oauth-app-https%3A%2F%2Fapp.example.com%3A8443",
  );
  assert.notEqual(
    oauthConnectorIdForRedirect("https://app.example.com:8443/cb"),
    oauthConnectorIdForRedirect("https://app.example.com/cb"),
  );
  // Encoding keeps lookalike hosts injective (underscore vs hyphen).
  assert.equal(
    oauthConnectorIdForRedirect("https://my_app.example.com/cb"),
    "oauth-app-https%3A%2F%2Fmy_app.example.com",
  );
  assert.notEqual(
    oauthConnectorIdForRedirect("https://my_app.example.com/cb"),
    oauthConnectorIdForRedirect("https://my-app.example.com/cb"),
  );
  // Loopback native apps (RFC 8252) get per-origin ids too, so two native
  // clients never rotate each other; a client that relinks on a new port
  // leaves its prior token valid until revoked or expired.
  assert.equal(
    oauthConnectorIdForRedirect("https://127.0.0.1:8765/cb"),
    "oauth-app-https%3A%2F%2F127.0.0.1%3A8765",
  );
  assert.notEqual(
    oauthConnectorIdForRedirect("https://127.0.0.1:8765/cb"),
    oauthConnectorIdForRedirect("https://127.0.0.1:9000/cb"),
  );
  assert.equal(
    oauthConnectorIdForRedirect("https://localhost:3000/cb"),
    "oauth-app-https%3A%2F%2Flocalhost%3A3000",
  );
});

test("authorize rejections: bad client, unregistered redirect, missing PKCE, setup mode", async () => {
  const h = await startHarness();
  try {
    const { challenge } = pkcePair();
    const base = new URL("/authorize", h.issuer);
    base.searchParams.set("response_type", "code");
    base.searchParams.set("client_id", CLIENT_ID);
    base.searchParams.set("redirect_uri", REDIRECT_URI);
    base.searchParams.set("code_challenge", challenge);
    base.searchParams.set("code_challenge_method", "S256");

    // Unknown client_id → direct 400, no redirect.
    const badClient = new URL(base);
    badClient.searchParams.set("client_id", "someone-else");
    const badClientResp = await fetch(badClient);
    assert.equal(badClientResp.status, 400);

    // Redirect URI not byte-exact in the allowlist → direct 400.
    const badRedirect = new URL(base);
    badRedirect.searchParams.set("redirect_uri", `${REDIRECT_URI}/extra`);
    const badRedirectResp = await fetch(badRedirect);
    assert.equal(badRedirectResp.status, 400);
    const badRedirectBody = (await badRedirectResp.json()) as { error_description?: string };
    assert.match(badRedirectBody.error_description ?? "", /redirect_uri/i);

    // Missing code_challenge → post-redirect error (302 back to the client
    // with ?error=, per OAuth error routing — redirect target is validated).
    const noPkce = new URL(base);
    noPkce.searchParams.delete("code_challenge");
    const noPkceResp = await fetch(noPkce, { redirect: "manual" });
    assert.equal(noPkceResp.status, 302);
    const errRedirect = new URL(noPkceResp.headers.get("location") ?? "");
    assert.equal(`${errRedirect.origin}${errRedirect.pathname}`, REDIRECT_URI);
    assert.equal(errRedirect.searchParams.get("error"), "invalid_request");

    // No pending txns were created by any rejected request.
    const pending = await fetch(`${h.issuer}/oauth/pending`, {
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    const pendingBody = (await pending.json()) as { pending: unknown[] };
    assert.equal(pendingBody.pending.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("setup mode (empty redirectUris): discovery live, every authorization refused", async () => {
  const h = await startHarness({ redirectUris: [] });
  try {
    const discovery = await fetch(`${h.issuer}/.well-known/oauth-authorization-server`);
    assert.equal(discovery.status, 200);

    const { challenge } = pkcePair();
    const url = new URL("/authorize", h.issuer);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    const resp = await fetch(url);
    assert.equal(resp.status, 400, "no redirect URI is registered, so authorization must refuse");
  } finally {
    await h.cleanup();
  }
});

test("token endpoint rejections: wrong secret, wrong verifier, code reuse, unknown refresh token", async () => {
  const h = await startHarness();
  try {
    // Set up an approved code via the normal flow, but do the exchange manually.
    const { verifier, challenge } = pkcePair();
    const url = new URL("/authorize", h.issuer);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    assert.equal((await fetch(url)).status, 200);
    const pendingBody = (await (
      await fetch(`${h.issuer}/oauth/pending`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })
    ).json()) as { pending: Array<{ ref: string }> };
    const ref = pendingBody.pending[0]?.ref;
    assert.ok(ref);
    const approveBody = (await (
      await fetch(`${h.issuer}/oauth/pending/${ref}/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      })
    ).json()) as { redirect: string };
    const code = new URL(approveBody.redirect).searchParams.get("code");
    assert.ok(code);

    const exchange = (body: Record<string, string>) =>
      fetch(`${h.issuer}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
      });

    // Wrong client secret → 400 invalid_client (token untouched, code intact).
    const wrongSecret = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: "wrong",
    });
    assert.equal(wrongSecret.status, 400);
    assert.equal(((await wrongSecret.json()) as { error?: string }).error, "invalid_client");

    // Wrong PKCE verifier → 400 invalid_grant.
    const wrongVerifier = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: randomBytes(48).toString("base64url"),
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(wrongVerifier.status, 400);
    assert.equal(((await wrongVerifier.json()) as { error?: string }).error, "invalid_grant");

    // Correct exchange succeeds…
    const good = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(good.status, 200);

    // …and the code is single-use: replay fails.
    const replay = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(replay.status, 400);
    assert.equal(((await replay.json()) as { error?: string }).error, "invalid_grant");

    // Unknown refresh tokens are invalid grants.
    const refresh = await exchange({
      grant_type: "refresh_token",
      refresh_token: "whatever",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    assert.equal(refresh.status, 400);
    assert.equal(OAuthErrorResponseSchema.parse(await refresh.json()).error, "invalid_grant");
  } finally {
    await h.cleanup();
  }
});

test("poll endpoint: wrong secret rejected, approved poll returns the callback redirect", async () => {
  const h = await startHarness();
  try {
    const { challenge } = pkcePair();
    const url = new URL("/authorize", h.issuer);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", "poll-state");
    const html = await (await fetch(url)).text();
    const txnMatch = html.match(/var txn = "([0-9a-f]{32})"/);
    const secretMatch = html.match(/var secret = "([0-9a-f]{32})"/);
    assert.ok(txnMatch?.[1] && secretMatch?.[1], "page must embed txn id and poll secret");
    const txn = txnMatch[1];
    const pollSecret = secretMatch[1];

    const poll = (body: unknown) =>
      fetch(`${h.issuer}/oauth/authorize/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // Wrong secret → 401; missing fields → 400.
    assert.equal((await poll({ txn, pollSecret: "0".repeat(32) })).status, 401);
    assert.equal((await poll({ txn })).status, 400);

    // Pending before decision.
    const pendingPoll = await poll({ txn, pollSecret });
    assert.equal(pendingPoll.status, 200);
    assert.deepEqual(await pendingPoll.json(), { status: "pending" });

    // Approve, then the poll returns the redirect with code + state.
    const pendingList = (await (
      await fetch(`${h.issuer}/oauth/pending`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })
    ).json()) as { pending: Array<{ ref: string }> };
    const ref = pendingList.pending[0]?.ref;
    assert.ok(ref);
    await fetch(`${h.issuer}/oauth/pending/${ref}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    const approvedPoll = (await (await poll({ txn, pollSecret })).json()) as {
      status: string;
      redirect: string;
    };
    assert.equal(approvedPoll.status, "approved");
    const redirect = new URL(approvedPoll.redirect);
    assert.equal(`${redirect.origin}${redirect.pathname}`, REDIRECT_URI);
    assert.equal(redirect.searchParams.get("state"), "poll-state");
    assert.ok(redirect.searchParams.get("code"));

    // Unknown txn reads as expired (no oracle for txn existence).
    const unknown = await poll({ txn: "f".repeat(32), pollSecret });
    assert.equal(unknown.status, 200);
    assert.deepEqual(await unknown.json(), { status: "expired" });
  } finally {
    await h.cleanup();
  }
});

test("operator endpoints require the operator token; deny flow reaches the poller", async () => {
  const h = await startHarness();
  try {
    const { challenge } = pkcePair();
    const url = new URL("/authorize", h.issuer);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    const html = await (await fetch(url)).text();
    const txn = html.match(/var txn = "([0-9a-f]{32})"/)?.[1];
    const pollSecret = html.match(/var secret = "([0-9a-f]{32})"/)?.[1];
    assert.ok(txn && pollSecret);

    // No token / bad token → 401 for pending list and decisions.
    assert.equal((await fetch(`${h.issuer}/oauth/pending`)).status, 401);
    const pendingList = (await (
      await fetch(`${h.issuer}/oauth/pending`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })
    ).json()) as { pending: Array<{ ref: string }> };
    const ref = pendingList.pending[0]?.ref;
    assert.ok(ref);
    assert.equal((await fetch(`${h.issuer}/oauth/pending/${ref}/deny`, { method: "POST" })).status, 401);

    // Deny with the operator token; the poller sees "denied".
    const deny = await fetch(`${h.issuer}/oauth/pending/${ref}/deny`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    assert.equal(deny.status, 200);
    const denied = await fetch(`${h.issuer}/oauth/authorize/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txn, pollSecret }),
    });
    assert.deepEqual(await denied.json(), { status: "denied" });

    // Approving a denied txn conflicts.
    const approveDenied = await fetch(`${h.issuer}/oauth/pending/${ref}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    assert.equal(approveDenied.status, 409);

    // Unknown ref → 404.
    const missing = await fetch(`${h.issuer}/oauth/pending/nope/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    assert.equal(missing.status, 404);
  } finally {
    await h.cleanup();
  }
});

test("disabled OAuth serves no facade endpoints and keeps the bare Bearer challenge", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-oauth-off-"));
  const tokensPath = path.join(dir, "tokens.json");
  const config = parseOAuthConfig({ enabled: false });
  const server = new EngramAccessHttpServer({
    service: serviceStub as unknown as EngramAccessService,
    host: "127.0.0.1",
    port: 0,
    authToken: OPERATOR_TOKEN,
    authTokenEntriesGetter: () => getAllValidTokenEntriesCached(tokensPath),
    tokenPathPolicy: (connector, pathname) => !isOAuthConnector(connector) || pathname === "/mcp",
    adminConsoleEnabled: false,
    externalRequestHandler: buildOAuthRequestHandler(config, { tokensPath }),
  });
  const status = await server.start();
  try {
    const base = `http://127.0.0.1:${status.port}`;
    for (const p of ["/.well-known/oauth-authorization-server", "/authorize", "/oauth/pending"]) {
      const resp = await fetch(`${base}${p}`);
      assert.notEqual(resp.status, 200, `${p} must not be served when OAuth is disabled`);
    }
    const unauth = await fetch(`${base}/mcp`, { method: "POST" });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("www-authenticate"), "Bearer");
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("oauth config parsing rejects invalid input and applies env overrides", async (t) => {
  // Invalid enum / URL / boolean values throw with precise messages.
  assert.throws(() => parseOAuthConfig({ enabled: true }), /issuerUrl/);
  assert.throws(
    () => parseOAuthConfig({ enabled: true, issuerUrl: "https://x.example", clientId: "c" }),
    /clientSecret/,
  );
  assert.throws(
    () =>
      parseOAuthConfig({
        enabled: true,
        issuerUrl: "http://not-localhost.example",
        clientId: "c",
        clientSecret: "s",
      }),
    /https/,
  );
  assert.throws(
    () =>
      parseOAuthConfig({
        enabled: true,
        issuerUrl: "https://x.example",
        clientId: "c",
        clientSecret: "s",
        tokenEndpointAuthMethod: "client_secret_basic",
      }),
    /tokenEndpointAuthMethod/,
  );
  assert.throws(
    () =>
      parseOAuthConfig({
        enabled: true,
        issuerUrl: "https://x.example",
        clientId: "c",
        clientSecret: "s",
        redirectUris: ["not-a-url"],
      }),
    /redirectUris\[0\]/,
  );
  assert.throws(() => parseOAuthConfig({ enabled: "maybe" }), /boolean/);

  // The http exception shares core's loopback classification (issue #3012):
  // any loopback spelling may use http; a LAN address may not.
  const loopbackIssuer = parseOAuthConfig({
    enabled: true,
    issuerUrl: "http://[::1]:4318",
    clientId: "c",
    clientSecret: "s",
  });
  assert.equal(loopbackIssuer.issuerUrl, "http://[::1]:4318");
  assert.throws(
    () =>
      parseOAuthConfig({
        enabled: true,
        issuerUrl: "http://127.0.0.1.evil.example",
        clientId: "c",
        clientSecret: "s",
      }),
    /https/,
  );

  // String booleans coerce ("false"/"0" are falsy — repo rule 24).
  assert.equal(parseOAuthConfig({ enabled: "false" }).enabled, false);
  assert.equal(parseOAuthConfig({ enabled: "0" }).enabled, false);

  // Env overrides win over the file block.
  const envKeys = [
    "REMNIC_OAUTH_ENABLED",
    "REMNIC_OAUTH_ISSUER_URL",
    "REMNIC_OAUTH_CLIENT_ID",
    "REMNIC_OAUTH_CLIENT_SECRET",
    "REMNIC_OAUTH_REDIRECT_URIS",
  ] as const;
  const saved = new Map(envKeys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.REMNIC_OAUTH_ENABLED = "true";
  process.env.REMNIC_OAUTH_ISSUER_URL = "https://env.example";
  process.env.REMNIC_OAUTH_CLIENT_ID = "env-client";
  process.env.REMNIC_OAUTH_CLIENT_SECRET = "env-secret";
  process.env.REMNIC_OAUTH_REDIRECT_URIS = "https://chatgpt.com/connector/oauth/a, https://chatgpt.com/connector/oauth/b";
  const parsed = applyOAuthEnvOverrides({ enabled: false, clientId: "file-client" });
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.issuerUrl, "https://env.example");
  assert.equal(parsed.clientId, "env-client");
  assert.deepEqual(parsed.redirectUris, [
    "https://chatgpt.com/connector/oauth/a",
    "https://chatgpt.com/connector/oauth/b",
  ]);
});

test("rate limiting: decision bucket returns JSON 429 when exhausted; poll bucket stays independent", async () => {
  const h = await startHarness();
  try {
    // The decision limiter is 30/min. Fire 31 approve attempts against a
    // non-existent ref (each would otherwise be a 404) — the 31st must be
    // a 429 from the limiter, proving the operator mutation route is
    // rate-limited.
    let sawRateLimit = false;
    let rateLimitBody: { error?: string } | undefined;
    for (let i = 0; i < 31; i++) {
      const resp = await fetch(`${h.issuer}/oauth/pending/no-such-ref/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      });
      if (resp.status === 429) {
        sawRateLimit = true;
        rateLimitBody = (await resp.json()) as { error?: string };
        break;
      }
    }
    assert.equal(sawRateLimit, true, "decision route must 429 once its bucket is exhausted");
    assert.equal(rateLimitBody?.error, "rate_limited", "429 body must be deterministic JSON");

    // The poll bucket is independent: even after the decision limiter
    // tripped, a poll still gets a normal (non-429) response.
    const poll = await fetch(`${h.issuer}/oauth/authorize/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txn: "f".repeat(32), pollSecret: "0".repeat(32) }),
    });
    assert.notEqual(poll.status, 429, "poll bucket must not be consumed by decision traffic");
  } finally {
    await h.cleanup();
  }
});

test("OAuthState.reviveCode: a persist failure can un-burn the code so the exchange retries", () => {
  const config = parseOAuthConfig({
    enabled: true,
    issuerUrl: "http://127.0.0.1:4318",
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUris: [REDIRECT_URI],
  });
  const state = new OAuthState(config);
  const txn = state.createPending({
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scopes: [],
    resource: undefined,
    state: undefined,
    codeChallenge: "x".repeat(43),
  });
  const { code } = state.approveByRef(txn.ref);

  // First exchange consumes the code.
  const first = state.takeCode({ code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: undefined });
  assert.ok(first, "first takeCode must succeed");
  // Single-use: a second attempt is rejected while consumed.
  assert.equal(
    state.takeCode({ code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: undefined }),
    undefined,
    "a consumed code must not be reusable",
  );
  // Simulating a token-persist failure: revive, then the retry succeeds.
  state.reviveCode(code);
  const retry = state.takeCode({ code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: undefined });
  assert.ok(retry, "revived code must be exchangeable again");

  // A binding mismatch is NOT revived by reviveCode (only un-burns; the
  // wrong-client attempt below still fails on its own merits).
  state.reviveCode(code);
  assert.equal(
    state.takeCode({ code, clientId: "someone-else", redirectUri: REDIRECT_URI, resource: undefined }),
    undefined,
    "wrong client_id must still be rejected after revive",
  );
});

test("token exchange: store failures return retryable 503 and preserve the code for one successful exchange", async () => {
  // tokensPath lives in a read-only directory, so token-store LOAD (file
  // absent → empty) works but the WRITE fails with EACCES — forcing the
  // real catch in exchangeAuthorizationCode without breaking reads.
  // Restoring write permission lets a retry of the SAME code succeed,
  // proving the code was not burned by the failed persist.
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-oauth-persistfail-"));
  const roDir = path.join(dir, "ro");
  await mkdir(roDir, { recursive: true });
  await chmod(roDir, 0o555);
  const tokensPath = path.join(roDir, "tokens.json"); // parent is read-only → EACCES on write
  const port = await reserveFreePort();
  const issuer = `http://127.0.0.1:${port}`;
  const config = parseOAuthConfig({
    enabled: true,
    issuerUrl: issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUris: [REDIRECT_URI],
  });
  const server = new EngramAccessHttpServer({
    service: serviceStub as unknown as EngramAccessService,
    host: "127.0.0.1",
    port,
    authToken: OPERATOR_TOKEN,
    authTokenEntriesGetter: () => getAllValidTokenEntriesCached(tokensPath),
    tokenPathPolicy: (connector, pathname) => !isOAuthConnector(connector) || pathname === "/mcp",
    adminConsoleEnabled: false,
    externalRequestHandler: buildOAuthRequestHandler(config, { tokensPath }),
  });
  await server.start();
  try {
    const { verifier, challenge } = pkcePair();
    const authorizeUrl = new URL("/authorize", issuer);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", CLIENT_ID);
    authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    assert.equal((await fetch(authorizeUrl)).status, 200);
    const pending = (await (
      await fetch(`${issuer}/oauth/pending`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })
    ).json()) as { pending: Array<{ ref: string }> };
    const ref = pending.pending[0]?.ref;
    assert.ok(ref);
    const approve = (await (
      await fetch(`${issuer}/oauth/pending/${ref}/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      })
    ).json()) as { redirect: string };
    const code = new URL(approve.redirect).searchParams.get("code");
    assert.ok(code);

    const exchange = () =>
      fetch(`${issuer}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: REDIRECT_URI,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        }),
      });

    const expectRetryable = async () => {
      const failed = await exchange();
      assert.equal(failed.status, 503);
      assert.ok(failed.headers.get("retry-after"));
      assert.equal(OAuthErrorResponseSchema.parse(await failed.json()).error, "temporarily_unavailable");
    };
    await expectRetryable();
    await chmod(roDir, 0o755);
    // A warm cache passes the availability probe, but commit must still read the damaged store.
    assert.deepEqual([...getAllValidTokenEntriesCached(tokensPath)], [], "no token may be persisted on failure");
    await writeFile(tokensPath, "{");
    await expectRetryable();
    await rm(tokensPath);
    const ok = await exchange();
    assert.equal(ok.status, 200, `retry must succeed after recovery: ${await ok.clone().text()}`);
    assert.match(((await ok.json()) as { access_token: string }).access_token, /^remnic_cg_/);

    // Single-use preserved: replaying the now-spent code fails.
    const replay = await exchange();
    assert.equal(replay.status, 400);
    assert.equal(((await replay.json()) as { error?: string }).error, "invalid_grant");
  } finally {
    await server.stop();
    await chmod(roDir, 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("applyOAuthEnvOverrides rejects a present-but-non-object server.oauth block", () => {
  // `"oauth": true` / a string is invalid config, not "disabled" — it must
  // throw rather than silently coerce to {} and turn OAuth off.
  for (const bad of [true, "on", 42, ["x"]]) {
    assert.throws(() => applyOAuthEnvOverrides(bad), /server\.oauth/);
  }
  // undefined (absent) is legal → disabled.
  assert.equal(applyOAuthEnvOverrides(undefined).enabled, false);
});

test("poll reports expired (not approved) once the authorization code is gone", () => {
  const config = parseOAuthConfig({
    enabled: true,
    issuerUrl: "http://127.0.0.1:4318",
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUris: [REDIRECT_URI],
  });
  const state = new OAuthState(config);
  const txn = state.createPending({
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scopes: [],
    resource: undefined,
    state: undefined,
    codeChallenge: "x".repeat(43),
  });
  state.approveByRef(txn.ref);
  // While the code is live, poll hands back the redirect.
  const approved = state.poll(txn.txn, txn.pollSecret);
  assert.equal(approved?.status, "approved");
  // Consume the code (as the token exchange does). The pending txn still
  // reads "approved" (600 s TTL) but the code (120 s TTL) is gone, so poll
  // must NOT redirect the browser to a dead code — it reports expired.
  const code = new URL((approved as { redirect: string }).redirect).searchParams.get("code");
  assert.ok(code, "approved poll must carry a code in the redirect");
  const taken = state.takeCode({ code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI, resource: undefined });
  assert.ok(taken, "sanity: code was consumable");
  const afterConsume = state.poll(txn.txn, txn.pollSecret);
  assert.equal(afterConsume?.status, "expired", "poll must not redirect with a spent/expired code");
});

test("approved transactions survive the pending TTL while the authorization code is still live", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  try {
    const config = parseOAuthConfig({
      enabled: true,
      issuerUrl: "http://127.0.0.1:4318",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUris: [REDIRECT_URI],
      approvalTtlSeconds: 1, // 1 s pending TTL vs 120 s code TTL
    });
    const state = new OAuthState(config);
    const txn = state.createPending({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scopes: [],
      resource: undefined,
      state: undefined,
      codeChallenge: "x".repeat(43),
    });
    state.approveByRef(txn.ref);
    // Advance PAST the 1 s pending TTL but well within the 120 s code TTL.
    t.mock.timers.tick(1_500);
    const stillApproved = state.poll(txn.txn, txn.pollSecret);
    assert.equal(stillApproved?.status, "approved", "approval before the deadline must remain redeemable");
    // Advance past the code TTL: now both code and txn are gone.
    t.mock.timers.tick(120_000);
    const afterCode = state.poll(txn.txn, txn.pollSecret);
    assert.equal(afterCode?.status, "expired");
  } finally {
    t.mock.timers.reset();
  }
});

function registerClient(h: Harness, metadata: Partial<OAuthClientMetadata> & { application_type?: string }) {
  return fetch(`${h.issuer}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [CLAUDE_REDIRECT_URI], ...metadata }),
  });
}

test("dynamic public client completes PKCE and MCP initialization without a secret", async (t) => {
  const h = await startHarness();
  t.after(h.cleanup);
  const response = await registerClient(h, {
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
  assert.equal(response.status, 201);
  const client = OAuthClientInformationFullSchema.parse(await response.json());
  assert.ok(client.client_id.length > 8);
  assert.equal(client.token_endpoint_auth_method, "none");
  assert.deepEqual(client.redirect_uris, [CLAUDE_REDIRECT_URI]);
  assert.equal(client.client_secret, undefined);
  const tokens = await completeOAuthFlowDetailed(h, {
    client,
    redirectUri: CLAUDE_REDIRECT_URI,
    expectPrefix: /^remnic_ca_/,
  });
  assert.equal(tokens.refresh_token, undefined, "only the authorization_code grant was registered");
  assert.equal((await mcpInitialize(h, tokens.access_token)).status, 200);
});

test("Claude confidential registration supports PKCE, restart and authenticated refresh", async (t) => {
  const first = await startHarness({ tokenEndpointAuthMethod: "none" });
  t.after(first.cleanup);
  const discovery = await fetch(`${first.issuer}/.well-known/oauth-authorization-server`);
  const meta = OAuthMetadataSchema.parse(await discovery.json());
  assert.deepEqual(meta.token_endpoint_auth_methods_supported, ["client_secret_post", "none"]);
  const response = await registerClient(first, {
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "web",
    client_name: "Claude",
  });
  assert.equal(response.status, 201);
  const client = OAuthClientInformationFullSchema.parse(await response.json());
  assert.ok(client.client_secret);
  assert.equal(client.client_secret_expires_at, 0);
  assert.equal(client.token_endpoint_auth_method, "client_secret_post");
  assert.deepEqual(client.grant_types, ["authorization_code", "refresh_token"]);
  const issued = await completeOAuthFlowDetailed(first, {
    client,
    redirectUri: CLAUDE_REDIRECT_URI,
    expectPrefix: /^remnic_ca_/,
  });
  assert.ok(issued.refresh_token);
  assert.equal((await mcpInitialize(first, issued.access_token)).status, 200);
  await first.server.stop();

  const second = await startHarness(undefined, { tokensPath: first.tokensPath });
  t.after(second.cleanup);
  const refresh = await exchangeRefreshToken(second, issued.refresh_token, client.client_id, client.client_secret);
  assert.equal(refresh.status, 200);
  const rotated = OAuthTokensSchema.parse(await refresh.json());
  assert.ok(rotated.refresh_token);
  assert.notEqual(rotated.refresh_token, issued.refresh_token);
  assert.equal((await mcpInitialize(second, rotated.access_token)).status, 200);
});

test("registration requires exact configured HTTPS callbacks and supported grants and responses", async (t) => {
  const h = await startHarness();
  t.after(h.cleanup);
  for (const metadata of [
    { redirect_uris: [`${CLAUDE_REDIRECT_URI}/other`] },
    { redirect_uris: [CLAUDE_REDIRECT_URI, "https://example.org/callback"] },
    { grant_types: ["refresh_token"] },
    { grant_types: ["authorization_code", "client_credentials"] },
    { response_types: ["code", "token"] },
    { token_endpoint_auth_method: "client_secret_basic" },
  ]) {
    const response = await registerClient(h, metadata);
    assert.equal(response.status, 400, JSON.stringify(metadata));
    assert.equal(OAuthErrorResponseSchema.parse(await response.json()).error, "invalid_client_metadata");
  }
  const setup = await startHarness({ redirectUris: [] });
  t.after(setup.cleanup);
  assert.equal((await registerClient(setup, { token_endpoint_auth_method: "none" })).status, 400);
});

test("dynamic registry creates private storage, reloads clients and honors callback changes", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dcr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regPath = path.join(dir, "new", "oauth-clients.json");
  const registry = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  const client = registry.register({
    redirect_uris: [CLAUDE_REDIRECT_URI],
    token_endpoint_auth_method: "none",
    client_name: "persist-me",
  });
  assert.deepEqual(registry.getClient(client.client_id), client);
  assert.equal((await stat(regPath)).mode & 0o777, 0o600);
  const reloaded = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  assert.deepEqual(reloaded.getClient(client.client_id), client);
  assert.equal(new DynamicClientRegistry(regPath, []).getClient(client.client_id), undefined);
  assert.throws(() => registry.register({ redirect_uris: ["http://example.com/callback"] }), /https/);
  assert.throws(() => registry.register({ redirect_uris: [] }), /between 1 and 5/);
  assert.throws(() => registry.register({ redirect_uris: ["not a url"] }), /valid URL/);
});

test("registry reads both earlier public and confidential registration formats without re-registration", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dcr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regPath = path.join(dir, "oauth-clients.json");
  const original = {
    client_id: "public-client",
    client_id_issued_at: 1234,
    redirect_uris: [CLAUDE_REDIRECT_URI],
  };
  const confidential = {
    ...original,
    client_id: "private-client",
    token_endpoint_auth_method: "client_secret_post",
    client_secret: randomBytes(32).toString("hex"),
    client_secret_expires_at: 0,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
  const incomplete = { ...original, client_id: "incomplete", token_endpoint_auth_method: "client_secret_post" };
  const missingRedirects = { client_id: "missing-redirects" };
  const clients = [original, incomplete, missingRedirects, confidential];
  await writeFile(regPath, JSON.stringify({ clients }), { mode: 0o600 });
  const registry = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  assert.equal(registry.getClient(original.client_id)?.token_endpoint_auth_method, "none");
  assert.equal(registry.getClient(incomplete.client_id), undefined);
  assert.deepEqual(registry.getClient(confidential.client_id), confidential);
  assert.equal(registry.getClient(missingRedirects.client_id), undefined);
  assert.ok(registry.register({ redirect_uris: [CLAUDE_REDIRECT_URI] }).client_id);
});

test("registry rejects malformed redirects and checks admission before normalizing grants", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dcr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regPath = path.join(dir, "oauth-clients.json");
  const registry = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  for (const value of [undefined, null, CLAUDE_REDIRECT_URI]) {
    const input = { redirect_uris: [CLAUDE_REDIRECT_URI] };
    Reflect.set(input, "redirect_uris", value);
    assert.throws(() => registry.register(input), /redirect_uris must/);
  }
  const invalidGrants = { grant_types: ["refresh_token"] };
  assert.throws(() => registry.register({ redirect_uris: [OTHER_REDIRECT_URI], ...invalidGrants }), /not configured/);
  await writeFile(regPath, "invalid");
  const unavailable = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  assert.throws(() => unavailable.register({ redirect_uris: [CLAUDE_REDIRECT_URI], ...invalidGrants }), /unavailable/);
});

test("only the operator can free a registration slot without disrupting other clients", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dcr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regPath = path.join(dir, "oauth-clients.json");
  const clients = Array.from({ length: 49 }, (_, i) => ({
    client_id: `unused-${i}`,
    redirect_uris: [CLAUDE_REDIRECT_URI],
  }));
  await writeFile(regPath, JSON.stringify({ clients }), { mode: 0o600 });
  const h = await startHarness(undefined, { tokensPath: path.join(dir, "tokens.json") });
  t.after(h.cleanup);
  const response = await registerClient(h, {
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["authorization_code", "refresh_token"],
  });
  assert.equal(response.status, 201);
  const client = OAuthClientInformationFullSchema.parse(await response.json());
  const issued = await completeOAuthFlowDetailed(h, {
    client,
    redirectUri: CLAUDE_REDIRECT_URI,
    expectPrefix: /^remnic_ca_/,
  });
  assert.ok(issued.refresh_token);
  const remove = (id: string, token?: string) => fetch(`${h.issuer}/oauth/clients/${id}`, {
    method: "DELETE",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  assert.equal((await remove("unused-0")).status, 401);
  assert.equal((await remove("unused-0", issued.access_token)).status, 401);
  assert.equal((await remove(CLIENT_ID, OPERATOR_TOKEN)).status, 404);
  assert.equal((await registerClient(h, {})).status, 400);
  assert.equal((await remove("unused-0", OPERATOR_TOKEN)).status, 204);
  assert.equal((await remove("unused-0", OPERATOR_TOKEN)).status, 404);
  assert.equal((await registerClient(h, {})).status, 201);
  assert.equal((await registerClient(h, {})).status, 400);
  const reloaded = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  assert.equal(reloaded.getClient("unused-0"), undefined);
  assert.deepEqual(reloaded.getClient(client.client_id), client);
  const refresh = await exchangeRefreshToken(h, issued.refresh_token, client.client_id, client.client_secret);
  assert.equal(refresh.status, 200);
});

test("registry keeps a renamed deletion when directory sync is unsupported", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dcr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regPath = path.join(dir, "oauth-clients.json");
  const registry = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  const client = registry.register({ redirect_uris: [CLAUDE_REDIRECT_URI] });
  const sync = fs.fsyncSync;
  let attempted = false;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (!fs.fstatSync(fd).isDirectory()) return sync(fd);
    attempted = true;
    throw new Error("directory fsync unsupported");
  });
  assert.equal(registry.remove(client.client_id), true);
  assert.equal(attempted, true);
  assert.equal(registry.getClient(client.client_id), undefined);
  assert.equal(new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]).getClient(client.client_id), undefined);
});

test("the dynamic registry bounds registrations and publishes only successful writes", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-dcr-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regPath = path.join(dir, "oauth-clients.json");
  const registry = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  const metadata = { redirect_uris: [CLAUDE_REDIRECT_URI], token_endpoint_auth_method: "none" };
  await mkdir(regPath);
  assert.throws(() => registry.register({ ...metadata, client_id: "uncommitted" }));
  assert.equal(registry.getClient("uncommitted"), undefined);
  await rm(regPath, { recursive: true });
  const first = registry.register(metadata);
  for (let i = 1; i < 50; i++) registry.register(metadata);
  assert.throws(() => registry.register(metadata), /limit reached/);
  assert.throws(() => registry.register({ ...metadata, grant_types: ["refresh_token"] }), /limit reached/);
  const reloaded = new DynamicClientRegistry(regPath, [CLAUDE_REDIRECT_URI]);
  await rm(regPath);
  await mkdir(regPath);
  assert.throws(() => reloaded.remove(first.client_id));
  assert.deepEqual(reloaded.getClient(first.client_id), first);
  assert.throws(() => reloaded.register(metadata), /limit reached/);
});
