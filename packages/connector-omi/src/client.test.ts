import assert from "node:assert/strict";
import { test } from "node:test";

import { OmiApiError, OmiClient } from "./client.js";

type FetchCall = { url: string; headers: Record<string, string> };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A 200 conversations page carrying the API's pagination headers. */
function pagedResponse(
  rows: Array<{ id: string }>,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(rows), {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const DAY = {
  startIso: "2026-06-10T00:00:00Z",
  endIso: "2026-06-11T00:00:00Z",
};

function makeClient(
  responses: Array<Response | Error>,
  options: Partial<ConstructorParameters<typeof OmiClient>[0]> = {},
): { client: OmiClient; calls: FetchCall[]; sleeps: number[] } {
  const calls: FetchCall[] = [];
  const sleeps: number[] = [];
  const client = new OmiClient({
    apiKey: "omi_dev_synthetic_not_real",
    fetchImpl: (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      calls.push({
        url: String(input),
        headers: Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>),
        ),
      });
      const next = responses.shift();
      if (next === undefined) throw new Error("unexpected extra fetch call");
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { client, calls, sleeps };
}

test("constructor demands a key and rejects partial legacy credentials", () => {
  assert.throws(() => new OmiClient({ apiKey: "" }), /OMI_API_KEY/);
  assert.throws(
    () => new OmiClient({ apiKey: "omi_dev_x", appId: "app-123" }),
    /both.*appId.*userId|userId.*both/s,
  );
  assert.throws(
    () => new OmiClient({ apiKey: "omi_dev_x", userId: "uid-456" }),
    /both.*appId.*userId|appId.*both/s,
  );
});

test("listConversations uses the Developer API with transcripts included", async () => {
  const { client, calls } = makeClient([jsonResponse([])]);
  const page = await client.listConversations({
    startIso: "2026-06-10T00:00:00-05:00",
    endIso: "2026-06-11T00:00:00-05:00",
  });
  assert.equal(page.conversations.length, 0);
  assert.equal(page.nextOffset, null);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v1/dev/user/conversations");
  assert.equal(url.searchParams.get("start_date"), "2026-06-10T00:00:00-05:00");
  assert.equal(url.searchParams.get("end_date"), "2026-06-11T00:00:00-05:00");
  assert.equal(url.searchParams.get("include_transcript"), "true");
  assert.equal(url.searchParams.get("limit"), "100");
  assert.equal(url.searchParams.get("uid"), null);
  assert.equal(calls[0].headers.Authorization, "Bearer omi_dev_synthetic_not_real");
});

test("legacy integration mode sends uid, repeated statuses, and unlimited segments", async () => {
  const { client, calls } = makeClient([jsonResponse({ conversations: [] })], {
    apiKey: "sk_synthetic_not_real",
    appId: "app-123",
    userId: "uid-456",
  });
  const page = await client.listConversations({
    startIso: "2026-06-10T00:00:00-05:00",
    endIso: "2026-06-11T00:00:00-05:00",
  });
  assert.equal(page.conversations.length, 0);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v2/integrations/app-123/conversations");
  assert.equal(url.searchParams.get("uid"), "uid-456");
  assert.equal(url.searchParams.get("max_transcript_segments"), "-1");
  assert.equal(url.searchParams.get("include_discarded"), "false");
  assert.deepEqual(url.searchParams.getAll("statuses"), ["completed"]);
});

test("offset pagination advances only on full pages", async () => {
  const fullPage = Array.from({ length: 100 }, (_, index) => ({
    id: `c${index}`,
  }));
  const { client } = makeClient([
    jsonResponse(fullPage),
    jsonResponse([{ id: "last" }]),
  ]);
  const first = await client.listConversations({
    startIso: "2026-06-10T00:00:00Z",
    endIso: "2026-06-11T00:00:00Z",
  });
  assert.equal(first.nextOffset, 100);
  const second = await client.listConversations({
    startIso: "2026-06-10T00:00:00Z",
    endIso: "2026-06-11T00:00:00Z",
    offset: first.nextOffset ?? 0,
  });
  assert.equal(second.nextOffset, null);
});

test("a short page continues from X-Omi-Next-Offset while X-Omi-Has-More is true", async () => {
  const { client, calls } = makeClient([
    pagedResponse([{ id: "late-1" }, { id: "late-2" }], {
      "X-Omi-Has-More": "true",
      // Counts stored rows, including ones the list skipped, so it is
      // not offset + returned rows.
      "X-Omi-Next-Offset": "37",
    }),
    pagedResponse([{ id: "early-1" }], { "X-Omi-Has-More": "false" }),
  ]);
  const first = await client.listConversations(DAY);
  assert.deepEqual(first.conversations.map((c) => c.id), ["late-1", "late-2"]);
  assert.equal(first.nextOffset, 37);
  const second = await client.listConversations({ ...DAY, offset: first.nextOffset ?? 0 });
  assert.deepEqual(second.conversations.map((c) => c.id), ["early-1"]);
  assert.equal(second.nextOffset, null);
  assert.equal(new URL(calls[1].url).searchParams.get("offset"), "37");
});

test("an empty page is not the end while the API reports more rows", async () => {
  const { client } = makeClient([
    pagedResponse([], { "X-Omi-Has-More": "true", "X-Omi-Next-Offset": "40" }),
    pagedResponse([], { "X-Omi-List-Truncated": "true", "X-Omi-Next-Offset": "80" }),
    pagedResponse([{ id: "only" }], { "X-Omi-Next-Offset": "12" }),
  ]);
  assert.equal((await client.listConversations(DAY)).nextOffset, 40);
  assert.equal((await client.listConversations({ ...DAY, offset: 40 })).nextOffset, 80);
  // The next-offset header alone means more rows exist.
  assert.equal((await client.listConversations(DAY)).nextOffset, 12);
});

test("X-Omi-Has-More false ends pagination even on a full page", async () => {
  const fullPage = Array.from({ length: 100 }, (_, index) => ({ id: `c${index}` }));
  const { client } = makeClient([
    pagedResponse(fullPage, { "X-Omi-Has-More": "false" }),
  ]);
  assert.equal((await client.listConversations(DAY)).nextOffset, null);
});

test("more rows without a usable next offset resume after the rows returned", async () => {
  const { client } = makeClient([
    pagedResponse([{ id: "a" }, { id: "b" }, { id: "c" }], {
      "X-Omi-Has-More": "true",
    }),
    // A next offset that does not move forward cannot be followed.
    pagedResponse([{ id: "d" }], {
      "X-Omi-Has-More": "true",
      "X-Omi-Next-Offset": "50",
    }),
    pagedResponse([{ id: "e" }], {
      "X-Omi-Has-More": "true",
      "X-Omi-Next-Offset": "not-a-number",
    }),
  ]);
  assert.equal((await client.listConversations(DAY)).nextOffset, 3);
  assert.equal((await client.listConversations({ ...DAY, offset: 50 })).nextOffset, 51);
  assert.equal((await client.listConversations({ ...DAY, offset: 9 })).nextOffset, 10);
});

test("an incomplete page that cannot be continued fails instead of ending the day", async () => {
  const stuck: Array<Record<string, string>> = [
    { "X-Omi-Has-More": "true" },
    { "X-Omi-List-Truncated": "true" },
    { "X-Omi-Has-More": "true", "X-Omi-Next-Offset": "20" },
  ];
  for (const headers of stuck) {
    const { client } = makeClient([pagedResponse([], headers)]);
    await assert.rejects(client.listConversations({ ...DAY, offset: 20 }), {
      name: "OmiApiError",
      message: /more conversations after offset 20/,
    });
  }
});

test("listConversations keeps Remnic day windows half-open", async () => {
  const { client } = makeClient([
    jsonResponse([
      { id: "inside", started_at: "2026-06-10T23:59:59.999-05:00" },
      { id: "midnight", started_at: "2026-06-11T00:00:00-05:00" },
    ]),
  ]);
  const page = await client.listConversations({
    startIso: "2026-06-10T00:00:00-05:00",
    endIso: "2026-06-11T00:00:00-05:00",
  });
  assert.deepEqual(
    page.conversations.map((conversation) => conversation.id),
    ["inside"],
  );
});

test("listConversations drops explicit non-completed statuses", async () => {
  const { client } = makeClient([
    jsonResponse([
      { id: "statusless", started_at: "2026-06-10T12:00:00-05:00" },
      {
        id: "complete",
        status: "completed",
        started_at: "2026-06-10T13:00:00-05:00",
      },
      {
        id: "in-progress",
        status: "in_progress",
        started_at: "2026-06-10T14:00:00-05:00",
      },
    ]),
  ]);
  const page = await client.listConversations({
    startIso: "2026-06-10T00:00:00-05:00",
    endIso: "2026-06-11T00:00:00-05:00",
  });
  assert.deepEqual(
    page.conversations.map((conversation) => conversation.id),
    ["statusless", "complete"],
  );
});

test("listMemories uses Developer API arrays and validates shape", async () => {
  const { client, calls } = makeClient([
    jsonResponse([{ id: "m1", content: "User likes tea." }]),
  ]);
  const page = await client.listMemories();
  assert.equal(page.memories.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v1/dev/user/memories");
  assert.equal(url.searchParams.get("uid"), null);

  const { client: badClient } = makeClient([jsonResponse({})]);
  await assert.rejects(badClient.listMemories(), /unexpected memories shape/);
});

test("legacy listMemories paginates with uid and validates the envelope", async () => {
  const { client, calls } = makeClient(
    [jsonResponse({ memories: [{ id: "m1", content: "User likes tea." }] })],
    {
      apiKey: "sk_synthetic_not_real",
      appId: "app-123",
      userId: "uid-456",
    },
  );
  const page = await client.listMemories();
  assert.equal(page.memories.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, "/v2/integrations/app-123/memories");
  assert.equal(url.searchParams.get("uid"), "uid-456");

  const { client: badClient } = makeClient([jsonResponse({})], {
    apiKey: "sk_synthetic_not_real",
    appId: "app-123",
    userId: "uid-456",
  });
  await assert.rejects(badClient.listMemories(), /missing memories array/);
});

test("FastAPI detail strings surface in errors without leaking the key", async () => {
  const { client } = makeClient([
    jsonResponse({ detail: "App is not enabled for this user" }, 403),
  ]);
  await assert.rejects(
    client.listConversations({
      startIso: "2026-06-10T00:00:00Z",
      endIso: "2026-06-11T00:00:00Z",
    }),
    (err: unknown) =>
      err instanceof OmiApiError &&
      err.status === 403 &&
      err.detail === "App is not enabled for this user" &&
      !err.message.includes("omi_dev_synthetic_not_real"),
  );
});

test("retries 429 honoring Retry-After and 5xx with backoff", async () => {
  const { client, sleeps } = makeClient([
    new Response(JSON.stringify({ detail: "Rate limit exceeded." }), {
      status: 429,
      headers: { "Retry-After": "3" },
    }),
    jsonResponse({}, 502),
    jsonResponse([]),
  ]);
  const page = await client.listConversations({
    startIso: "2026-06-10T00:00:00Z",
    endIso: "2026-06-11T00:00:00Z",
  });
  assert.equal(page.conversations.length, 0);
  assert.deepEqual(sleeps, [3_000, 2_000]);
});

test("verifyAuth reduces foreign network failures to name + code", async () => {
  const pathy = new Error("connect ETIMEDOUT /home/someone/.cache/loader/path.js");
  (pathy as NodeJS.ErrnoException).code = "ETIMEDOUT";
  const { client } = makeClient([pathy, pathy, pathy, pathy]);
  const result = await client.verifyAuth();
  assert.equal(result.ok, false);
  // The exhausted-retry OmiApiError message carries the scrubbed code…
  assert.match(result.detail ?? "", /ETIMEDOUT|Error/);
  // …and never the raw path.
  assert.ok(!(result.detail ?? "").includes("/home/someone"));
});

test("verifyAuth maps the authorization chain to actionable detail", async () => {
  {
    const { client } = makeClient([
      jsonResponse({ detail: "Invalid API key" }, 403),
    ]);
    const result = await client.verifyAuth();
    assert.equal(result.ok, false);
    assert.match(result.detail ?? "", /Invalid API key/);
    assert.match(result.detail ?? "", /Developer API key rejected/);
  }
  {
    const { client } = makeClient([jsonResponse({ detail: "not found" }, 404)], {
      apiKey: "sk_synthetic_not_real",
      appId: "app-123",
      userId: "uid-456",
    });
    const result = await client.verifyAuth();
    assert.equal(result.ok, false);
    assert.match(result.detail ?? "", /appId/);
  }
  {
    const { client } = makeClient([jsonResponse([])]);
    assert.deepEqual(await client.verifyAuth(), { ok: true });
  }
});
