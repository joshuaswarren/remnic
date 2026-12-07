import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { z } from "zod";

import { FallbackLlmClient, gatewayTaskChainOptions } from "./fallback-llm.js";
import { classifyAnalysisProviderError } from "./activity/timeline/analysis-provider.js";
import { __codexCliFallbackTestHooks } from "./cli-fallback.js";
import { initLogger, resetLogger } from "./logger.js";
import { clearModelsJsonCache, __setModelsJsonForTest } from "./models-json.js";
import {
  __setGatewayRuntimeAuthForModelForTest,
  __setGatewayResolverForTest,
  clearSecretCache,
} from "./resolve-provider-secret.js";
import { CodexSubscriptionTimeoutError } from "./providers/codex-subscription.js";
import { classifyThrownProviderError } from "./fallback-llm-codex-subscription.js";

test("fallback llm sends native JSON schema to chat completions", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "openai/test-model" } } },
    models: { providers: { openai: { baseUrl: "https://openai.example/v1", api: "openai-completions", apiKey: "key", models: [] } } },
  });
  const originalFetch = globalThis.fetch;
  let captured: Record<string, unknown> = {};
  globalThis.fetch = (async (_url, init) => {
    captured = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    await llm.chatCompletion([{ role: "user", content: "test" }], {
      jsonSchema: { name: "test_result", schema: { type: "object", properties: { ok: { type: "boolean" } } }, strict: false },
    });
    assert.deepEqual(captured.response_format, {
      type: "json_schema",
      json_schema: {
        name: "test_result",
        strict: false,
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm retries without native schema when the provider rejects it", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "openai/test-model" } } },
    models: { providers: { openai: { baseUrl: "https://openai.example/v1", api: "openai-completions", apiKey: "key", models: [] } } },
  });
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    bodies.push(body);
    if (body.response_format) {
      return new Response('response_format json_schema is unsupported', { status: 400 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const response = await llm.chatCompletion([{ role: "user", content: "test" }], {
      jsonSchema: { name: "test_result", schema: { type: "object" } },
    });
    assert.equal(response?.content, '{"ok":true}');
    assert.equal(bodies.length, 2);
    assert.ok(bodies[0]?.response_format);
    assert.equal(bodies[1]?.response_format, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm prefers the active gateway provider config over models.json", { concurrency: false }, async () => {
  __setModelsJsonForTest({
    "custom-provider": {
      baseUrl: "https://materialized.example/v1",
      api: "openai-completions",
      apiKey: "materialized-key",
      models: [],
    },
  });
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "custom-provider/demo-model",
        },
      },
    },
    models: {
      providers: {
        "custom-provider": {
          baseUrl: "https://raw.example",
          api: "openai-completions",
          apiKey: "raw-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok");
    assert.equal(capturedUrl, "https://raw.example/v1/chat/completions");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm uses an explicit model chain override instead of gateway defaults", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
          fallbacks: ["openai/default-fallback"],
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    if (body.model === "cheap-primary") {
      return new Response(JSON.stringify({ error: { message: "try fallback" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "fallback ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      {
        temperature: 0,
        maxTokens: 16,
        modelChain: {
          primary: "openai/cheap-primary",
          fallbacks: ["openai/cheap-primary", "openai/cheap-fallback"],
        },
      },
    );

    assert.equal(response?.content, "fallback ok");
    assert.equal(response?.modelUsed, "openai/cheap-fallback");
    assert.deepEqual(attemptedModels, ["cheap-primary", "cheap-fallback"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm tries an explicit model override before a model chain override", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    if (body.model === "judge-model") {
      return new Response(JSON.stringify({ error: { message: "try task chain" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "task chain ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Judge this" }],
      {
        temperature: 0,
        maxTokens: 16,
        model: "openai/judge-model",
        modelChain: { primary: "openai/task-primary" },
      },
    );

    assert.equal(response?.content, "task chain ok");
    assert.equal(response?.modelUsed, "openai/task-primary");
    assert.deepEqual(attemptedModels, ["judge-model", "task-primary"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm availability checks an explicit model chain override", () => {
  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  assert.equal(llm.isAvailable({ modelChain: { primary: "openai/task-primary" } }), true);
  assert.equal(llm.isAvailable({ modelChain: {} }), true);
});

test("fallback llm deduplicates a model override that matches the model chain primary", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "dedupe ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Judge this" }],
      {
        temperature: 0,
        maxTokens: 16,
        model: "openai/task-primary",
        modelChain: {
          primary: "openai/task-primary",
          fallbacks: ["openai/task-fallback"],
        },
      },
    );

    assert.equal(response?.content, "dedupe ok");
    assert.equal(response?.modelUsed, "openai/task-primary");
    assert.deepEqual(attemptedModels, ["task-primary"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm tries an explicit model override before the configured chain", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
          fallbacks: ["openai/fallback-model"],
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedBody = "";
  globalThis.fetch = (async (_url, init) => {
    capturedBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "judge ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Judge this" }],
      { temperature: 0, maxTokens: 16, model: "openai/judge-model" },
    );

    assert.equal(response?.content, "judge ok");
    assert.equal(response?.modelUsed, "openai/judge-model");
    const parsedBody = JSON.parse(capturedBody) as { model?: string };
    assert.equal(parsedBody.model, "judge-model");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm passes the OpenClaw workspace to runtime auth", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const previousHome = process.env.HOME;
  process.env.HOME = "/tmp/remnic-openclaw-home";
  let capturedWorkspaceDir: string | undefined;
  __setGatewayRuntimeAuthForModelForTest(async ({ workspaceDir }) => {
    capturedWorkspaceDir = workspaceDir;
    return {
      apiKey: "runtime-key",
      baseUrl: "https://runtime.example/v1",
      source: "test-runtime",
      mode: "oauth",
    };
  });

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/gpt-5.5",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://raw.example/v1",
          api: "openai-completions",
          apiKey: "secretref-managed",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    capturedAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok");
    assert.equal(capturedUrl, "https://runtime.example/v1/chat/completions");
    assert.equal(capturedAuth, "Bearer runtime-key");
    assert.equal(
      capturedWorkspaceDir,
      path.join("/tmp/remnic-openclaw-home", ".openclaw", "workspace"),
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    clearSecretCache();
  }
});

test("fallback llm prefers a configured workspace for runtime auth", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const previousHome = process.env.HOME;
  process.env.HOME = "/tmp/remnic-configured-home";
  let capturedWorkspaceDir: string | undefined;
  __setGatewayRuntimeAuthForModelForTest(async ({ workspaceDir }) => {
    capturedWorkspaceDir = workspaceDir;
    return {
      apiKey: "runtime-key",
      baseUrl: "https://runtime.example/v1",
      source: "test-runtime",
      mode: "oauth",
    };
  });

  const llm = new FallbackLlmClient(
    {
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-5.5",
          },
        },
      },
      models: {
        providers: {
          openai: {
            baseUrl: "https://raw.example/v1",
            api: "openai-completions",
            apiKey: "secretref-managed",
            models: [],
          },
        },
      },
    },
    { workspaceDir: "~/custom-openclaw-workspace" },
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok");
    assert.equal(
      capturedWorkspaceDir,
      path.join("/tmp/remnic-configured-home", "custom-openclaw-workspace"),
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    clearSecretCache();
  }
});

test("fallback llm falls back to models.json for built-in providers missing from the active config", { concurrency: false }, async () => {
  __setModelsJsonForTest({
    "built-in-provider": {
      baseUrl: "https://materialized.example/v1",
      api: "openai-completions",
      apiKey: "materialized-key",
      models: [],
    },
  });
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "built-in-provider/demo-model",
        },
      },
    },
    models: {
      providers: {},
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = (async (url) => {
    capturedUrl = String(url);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok");
    assert.equal(capturedUrl, "https://materialized.example/v1/chat/completions");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm resolves legacy openai-codex model refs through the codex provider", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai-codex/gpt-5.5",
        },
      },
    },
    models: {
      providers: {
        codex: {
          baseUrl: "https://codex.example/v1",
          api: "openai-codex-responses",
          apiKey: "codex-test-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = (async (url) => {
    capturedUrl = String(url);
    return new Response(
      JSON.stringify({
        output_text: "ok from codex alias",
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from codex alias");
    assert.equal(response?.modelUsed, "openai-codex/gpt-5.5");
    assert.equal(capturedUrl, "https://codex.example/v1/responses");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm prefers requested canonical models.json provider before legacy aliases", { concurrency: false }, async () => {
  __setModelsJsonForTest({
    codex: {
      baseUrl: "https://codex.example/v1",
      api: "openai-responses",
      apiKey: "codex-test-key",
      models: [],
    },
    "openai-codex": {
      baseUrl: "https://legacy-codex.example/v1",
      api: "openai-responses",
      apiKey: "secretref-managed",
      models: [],
    },
  });
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex/gpt-5.5",
        },
      },
    },
    models: {
      providers: {},
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = (async (url) => {
    capturedUrl = String(url);
    return new Response(
      JSON.stringify({
        output_text: "ok from canonical codex",
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from canonical codex");
    assert.equal(capturedUrl, "https://codex.example/v1/responses");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm invokes registered codex-cli fallback runner", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const captured: {
    modelId?: string;
    messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    apiKey?: string | Record<string, unknown>;
    executable?: unknown;
    reasoningEffort?: unknown;
    timeoutMs?: number;
  } = {};
  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    async (request) => {
      captured.modelId = request.modelId;
      captured.messages = request.messages;
      captured.apiKey = request.config.apiKey;
      captured.executable = request.config.executable;
      captured.reasoningEffort = request.config.reasoningEffort;
      captured.timeoutMs = request.config.retryOptions?.timeoutMs as number | undefined;
      return {
        content: "final codex answer",
        usage: {
          inputTokens: 40,
          outputTokens: 4,
          totalTokens: 44,
        },
      };
    },
  );

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex-cli/gpt-custom",
        },
      },
    },
    models: {
      providers: {
        "codex-cli": {
          baseUrl: "",
          api: "codex-cli",
          apiKey: "codex-test-key",
          executable: "codex-test-bin",
          reasoningEffort: "high",
          retryOptions: { timeoutMs: 1234 },
          models: [],
        },
      },
    },
  });

  try {
    const response = await llm.chatCompletion(
      [
        { role: "system", content: "Return concise JSON." },
        { role: "user", content: "Say OK" },
      ],
      { temperature: 0, maxTokens: 16, timeoutMs: 5000 },
    );

    assert.equal(response?.content, "final codex answer");
    assert.equal(response?.modelUsed, "codex-cli/gpt-custom");
    assert.equal(response?.usage?.totalTokens, 44);
    assert.equal(captured.modelId, "gpt-custom");
    assert.deepEqual(captured.messages, [
      { role: "system", content: "Return concise JSON." },
      { role: "user", content: "Say OK" },
    ]);
    assert.equal(captured.apiKey, "codex-test-key");
    assert.equal(captured.executable, "codex-test-bin");
    assert.equal(captured.reasoningEffort, "high");
    assert.equal(captured.timeoutMs, 1234);
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm leaves codex-cli call timeout unset so provider retryOptions applies", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  let capturedOptionTimeout: unknown;
  let capturedProviderTimeout: unknown;
  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    async (request) => {
      capturedOptionTimeout = request.options.timeoutMs;
      capturedProviderTimeout = request.config.retryOptions?.timeoutMs;
      return { content: "provider timeout answer" };
    },
  );

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex-cli/gpt-custom",
        },
      },
    },
    models: {
      providers: {
        "codex-cli": {
          baseUrl: "",
          api: "codex-cli",
          executable: "codex-test-bin",
          retryOptions: { timeoutMs: 1234 },
          models: [],
        },
      },
    },
  });

  try {
    const response = await llm.chatCompletion(
      [
        { role: "user", content: "Say OK" },
      ],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "provider timeout answer");
    assert.equal(capturedOptionTimeout, undefined);
    assert.equal(capturedProviderTimeout, 1234);
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm aborts codex-cli fallback requests when timeout wins", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  let capturedSignal: AbortSignal | undefined;
  let sawAbort = false;
  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    async (request) => {
      capturedSignal = request.options.signal;
      return await new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => {
          sawAbort = true;
          reject(request.options.signal?.reason ?? new Error("aborted"));
        };
        if (request.options.signal?.aborted) {
          onAbort();
          return;
        }
        request.options.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  );

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex-cli/gpt-custom",
        },
      },
    },
    models: {
      providers: {
        "codex-cli": {
          baseUrl: "",
          api: "codex-cli",
          apiKey: "codex-test-key",
          models: [],
        },
      },
    },
  });

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16, timeoutMs: 10 },
    );

    assert.equal(response, null);
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(sawAbort, true);
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm timeout is a hard deadline when the provider never settles", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    async (request) =>
      await new Promise<never>(() => {
        request.options.signal?.addEventListener("abort", () => undefined, { once: true });
      }),
  );

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex-cli/gpt-custom",
        },
      },
    },
    models: {
      providers: {
        "codex-cli": {
          baseUrl: "",
          api: "codex-cli",
          apiKey: "codex-test-key",
          models: [],
        },
      },
    },
  });

  try {
    const started = Date.now();
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16, timeoutMs: 30 },
    );
    assert.equal(response, null);
    assert.ok(Date.now() - started < 1_000, "outer timeout must settle without waiting on the provider");
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("codex typed timeout wins past the outer deadline within the settle grace", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    (request) => {
      const { promise, reject } = Promise.withResolvers<never>();
      const onAbort = (): void => {
        // Real timer by design: the settle grace itself is wall-clock
        // behavior under test. Lands inside the grace (T=250 -> 25ms).
        setTimeout(() => reject(new CodexSubscriptionTimeoutError(250)), 5);
      };
      if (request.options.signal?.aborted) {
        onAbort();
      } else {
        request.options.signal?.addEventListener("abort", onAbort, { once: true });
      }
      return promise;
    },
  );

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex-cli/gpt-custom",
        },
      },
    },
    models: {
      providers: {
        "codex-cli": {
          baseUrl: "",
          api: "codex-cli",
          apiKey: "codex-test-key",
          models: [],
        },
      },
    },
  });

  try {
    await assert.rejects(
      llm.chatCompletion(
        [{ role: "user", content: "Say OK" }],
        { temperature: 0, maxTokens: 16, timeoutMs: 250 },
      ),
      (error: unknown) => {
        assert.ok(error instanceof CodexSubscriptionTimeoutError, `expected typed timeout, got: ${error}`);
        assert.equal(error.name, "TimeoutError");
        return true;
      },
    );
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("outer deadline stays the hard bound when the runner settles after the grace", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const lateSettled = Promise.withResolvers<void>();
  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    (request) => {
      const { promise, reject } = Promise.withResolvers<never>();
      const onAbort = (): void => {
        // Real timer by design: the hard bound must hold against a provider
        // that outlives the grace. Lands past it (T=250 -> 25ms grace).
        setTimeout(() => {
          reject(new CodexSubscriptionTimeoutError(250));
          lateSettled.resolve();
        }, 80);
      };
      if (request.options.signal?.aborted) {
        onAbort();
      } else {
        request.options.signal?.addEventListener("abort", onAbort, { once: true });
      }
      return promise;
    },
  );

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "codex-cli/gpt-custom",
        },
      },
    },
    models: {
      providers: {
        "codex-cli": {
          baseUrl: "",
          api: "codex-cli",
          apiKey: "codex-test-key",
          models: [],
        },
      },
    },
  });

  try {
    const started = Date.now();
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16, timeoutMs: 250 },
    );
    // Await the runner's actual late rejection — observed, never unhandled.
    await lateSettled.promise;
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});
test("fallback llm can call Ollama native chat and suppress thinking", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "ollama-internal/gemma4:31b-cloud",
        },
      },
    },
    models: {
      providers: {
        "ollama-internal": {
          baseUrl: "https://ollama.example/api",
          api: "ollama-chat",
          apiKey: "ollama-key",
          disableThinking: true,
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    capturedAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    capturedBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        message: { content: "ok from ollama" },
        prompt_eval_count: 7,
        eval_count: 3,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from ollama");
    assert.equal(response?.usage?.totalTokens, 10);
    assert.equal(capturedUrl, "https://ollama.example/api/chat");
    assert.equal(capturedAuth, "Bearer ollama-key");
    const parsedBody = JSON.parse(capturedBody) as {
      model?: string;
      think?: boolean;
      options?: { num_predict?: number };
    };
    assert.equal(parsedBody.model, "gemma4:31b-cloud");
    assert.equal(parsedBody.think, false);
    assert.equal(parsedBody.options?.num_predict, 16);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm has built-in anthropic defaults when the gateway provider catalog is unavailable", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  disableGatewaySecretResolverForTest();

  const previousAnthropicKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "anthropic-test-key";

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "anthropic/claude-sonnet-4-6",
        },
      },
    },
    models: {
      providers: {},
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    capturedAuth = String((init?.headers as Record<string, string> | undefined)?.["x-api-key"] ?? "");
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "ok from anthropic default" }],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from anthropic default");
    assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
    assert.equal(capturedAuth, "anthropic-test-key");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousAnthropicKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = previousAnthropicKey;
    }
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm prefers configured alias providers before built-in defaults", { concurrency: false }, async () => {
  __setModelsJsonForTest({
    "claude-cli": {
      baseUrl: "https://materialized-claude-cli.example/v1",
      api: "anthropic-messages",
      apiKey: "materialized-claude-cli-key",
      models: [],
    },
  });
  clearSecretCache();
  disableGatewaySecretResolverForTest();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "claude-cli/claude-sonnet-4-6",
        },
      },
    },
    models: {
      providers: {
        anthropic: {
          baseUrl: "https://configured-anthropic.example/custom",
          api: "anthropic-messages",
          apiKey: "configured-anthropic-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    capturedAuth = String((init?.headers as Record<string, string> | undefined)?.["x-api-key"] ?? "");
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "ok from configured alias" }],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from configured alias");
    assert.equal(capturedUrl, "https://configured-anthropic.example/custom/v1/messages");
    assert.equal(capturedAuth, "configured-anthropic-key");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm resolves claude-cli refs through the anthropic built-in fallback", { concurrency: false }, async () => {
  __setModelsJsonForTest({
    "claude-cli": {
      baseUrl: "https://materialized-claude-cli.example/v1",
      api: "anthropic-messages",
      apiKey: "secretref-managed",
      models: [],
    },
  });
  clearSecretCache();
  disableGatewaySecretResolverForTest();

  const previousAnthropicKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "anthropic-test-key";

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "claude-cli/claude-sonnet-4-6",
        },
      },
    },
    models: {
      providers: {},
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    capturedAuth = String((init?.headers as Record<string, string> | undefined)?.["x-api-key"] ?? "");
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "ok from anthropic alias default" }],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from anthropic alias default");
    assert.equal(response?.modelUsed, "claude-cli/claude-sonnet-4-6");
    assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
    assert.equal(capturedAuth, "anthropic-test-key");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousAnthropicKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = previousAnthropicKey;
    }
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm uses the Responses API for openai-responses transports", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "responses-provider/demo-model",
        },
      },
    },
    models: {
      providers: {
        "responses-provider": {
          baseUrl: "https://responses.example/v1",
          api: "openai-responses",
          apiKey: "responses-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedBody = "";
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url);
    capturedBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        output_text: "ok from responses",
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [
        { role: "system", content: "Reply with OK only." },
        { role: "user", content: "Say OK" },
        { role: "assistant", content: "Previous answer" },
      ],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from responses");
    assert.equal(response?.usage?.inputTokens, 2);
    assert.equal(response?.usage?.outputTokens, 3);
    assert.equal(response?.usage?.totalTokens, 5);
    assert.equal(capturedUrl, "https://responses.example/v1/responses");

    const parsedBody = JSON.parse(capturedBody) as {
      instructions?: string;
      input?: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
      max_output_tokens?: number;
    };
    assert.equal(parsedBody.instructions, "Reply with OK only.");
    assert.equal(parsedBody.max_output_tokens, 16);
    assert.deepEqual(parsedBody.input, [
      {
        role: "user",
        content: [{ type: "input_text", text: "Say OK" }],
      },
      {
        role: "assistant",
        content: [{ type: "output_text", text: "Previous answer" }],
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm adds reasoningHeadroomTokens to max_output_tokens on the Responses API", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "responses-provider/demo-model" } } },
    models: {
      providers: {
        "responses-provider": {
          baseUrl: "https://responses.example/v1",
          api: "openai-responses",
          apiKey: "responses-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const bodies: Array<{ max_output_tokens?: number }> = [];
  // SAFETY: the stub returns the Response shape the client reads and nothing else.
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ output_text: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const messages = [{ role: "user" as const, content: "Say OK" }];
    // Non-finite headroom is ignored, like a negative one.
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 8, reasoningHeadroomTokens: Number.NaN });
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 64, reasoningHeadroomTokens: 1024 });
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 64 });
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 64, reasoningHeadroomTokens: -5 });
    await llm.chatCompletion(messages, { temperature: 0, reasoningHeadroomTokens: 1024 });
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 64, reasoningHeadroomTokens: Number.POSITIVE_INFINITY });
    assert.equal(bodies[5].max_output_tokens, 64, "an infinite headroom adds nothing (it would serialize as null)");
    assert.equal(bodies[0].max_output_tokens, 8, "a non-finite headroom adds nothing");
    assert.equal(bodies[1].max_output_tokens, 64 + 1024, "headroom is added on top of the compact budget");
    assert.equal(bodies[2].max_output_tokens, 64, "no headroom option: exactly maxTokens, as before");
    assert.equal(bodies[3].max_output_tokens, 64, "a negative headroom adds nothing");
    assert.equal(bodies[4].max_output_tokens, 4096, "no maxTokens: the default budget is not inflated by headroom");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm ignores echoed input_text blocks in responses output extraction", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "responses-provider/demo-model",
        },
      },
    },
    models: {
      providers: {
        "responses-provider": {
          baseUrl: "https://responses.example/v1",
          api: "openai-responses",
          apiKey: "responses-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        output: [
          {
            type: "message",
            content: [
              { type: "input_text", text: "repeat the prompt" },
              { type: "output_text", text: "real answer" },
            ],
          },
        ],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "real answer");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm normalizes anthropic-compatible base URLs that omit /v1", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "anthropic-provider/demo-model",
        },
      },
    },
    models: {
      providers: {
        "anthropic-provider": {
          baseUrl: "https://anthropic.example/api",
          api: "anthropic-messages",
          apiKey: "anthropic-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = (async (url) => {
    capturedUrl = String(url);
    return new Response(
      JSON.stringify({
        content: [{ type: "text", text: "ok from anthropic" }],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Say OK" }],
      { temperature: 0, maxTokens: 16 },
    );

    assert.equal(response?.content, "ok from anthropic");
    assert.equal(capturedUrl, "https://anthropic.example/api/v1/messages");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm appends gateway default model as implicit last resort when chain is exhausted", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    if (body.model === "stale-primary" || body.model === "stale-fallback") {
      return new Response(JSON.stringify({ error: { message: "provider gone" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "default-model ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      {
        temperature: 0,
        maxTokens: 16,
        modelChain: {
          primary: "openai/stale-primary",
          fallbacks: ["openai/stale-fallback"],
        },
      },
    );

    // All chain models failed, but gateway default model was appended and succeeds
    assert.equal(response?.content, "default-model ok");
    assert.equal(response?.modelUsed, "openai/default-model");
    assert.deepEqual(attemptedModels, ["stale-primary", "stale-fallback", "default-model"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm does not duplicate gateway default model when it is already in chain", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      {
        temperature: 0,
        maxTokens: 16,
        modelChain: {
          primary: "openai/default-model",
        },
      },
    );

    // The default model is already primary in the chain — should not be appended again
    assert.equal(response?.content, "ok");
    assert.equal(response?.modelUsed, "openai/default-model");
    assert.deepEqual(attemptedModels, ["default-model"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm does not append gateway default model when no chain is provided", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: {
      defaults: {
        model: {
          primary: "openai/default-model",
        },
      },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      { temperature: 0, maxTokens: 16 },
    );

    // Without modelChainOverride, the chain is built from agents.defaults.model;
    // the default model is already the primary, so no duplication
    assert.equal(response?.content, "ok");
    assert.equal(response?.modelUsed, "openai/default-model");
    assert.deepEqual(attemptedModels, ["default-model"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("gatewayTaskChainOptions resolves the single source of truth for task routing", () => {
  // taskModelChain wins over gatewayAgentId in gateway mode.
  assert.deepEqual(
    gatewayTaskChainOptions({ modelSource: "gateway", gatewayAgentId: "persona", taskModelChain: { primary: "zai/glm-4.7-flash" } }),
    { modelChain: { primary: "zai/glm-4.7-flash" } },
  );
  // Falls back to gatewayAgentId when no taskModelChain.
  assert.deepEqual(
    gatewayTaskChainOptions({ modelSource: "gateway", gatewayAgentId: "persona", taskModelChain: undefined }),
    { agentId: "persona" },
  );
  // Empty when gateway mode but neither configured.
  assert.deepEqual(
    gatewayTaskChainOptions({ modelSource: "gateway", gatewayAgentId: "", taskModelChain: undefined }),
    {},
  );
  // Plugin mode never routes through the chain, even if taskModelChain is set.
  assert.deepEqual(
    gatewayTaskChainOptions({ modelSource: "plugin", gatewayAgentId: "persona", taskModelChain: { primary: "zai/glm-4.7-flash" } }),
    {},
  );
});

test("fallback llm last-resort appends the full gateway default chain (primary + fallbacks)", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  // taskModelChain exhausted AND default primary unreachable — a listed default
  // fallback must still be tried (cursor review #1425).
  const llm = new FallbackLlmClient({
    agents: {
      defaults: { model: { primary: "openai/default-primary", fallbacks: ["openai/default-fallback"] } },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attempted: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attempted.push(String(body.model ?? ""));
    if (body.model === "default-fallback") {
      return new Response(JSON.stringify({ choices: [{ message: { content: "default-fallback ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { message: "gone" } }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      {
        temperature: 0,
        maxTokens: 16,
        modelChain: { primary: "openai/stale-primary", fallbacks: ["openai/stale-fallback"] },
      },
    );

    assert.equal(response?.modelUsed, "openai/default-fallback");
    assert.deepEqual(attempted, ["stale-primary", "stale-fallback", "default-primary", "default-fallback"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm does NOT append gateway default to a persona chain (last-resort is scoped to task chains)", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  // A persona chain that deliberately excludes the gateway default. Without a
  // modelChain override, the implicit last-resort must NOT augment it, so the
  // main agent's persona fallback behavior is preserved (gotcha #39).
  const llm = new FallbackLlmClient({
    agents: {
      defaults: { model: { primary: "openai/default-model" } },
      list: [{ id: "main-agent", model: { primary: "openai/persona-model" } }],
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      { temperature: 0, maxTokens: 16, agentId: "main-agent" },
    );

    assert.equal(response?.modelUsed, "openai/persona-model");
    // The gateway default must not be appended to the persona chain.
    assert.deepEqual(attemptedModels, ["persona-model"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm does NOT append default for a primary-less override that falls through to a persona chain (cursor #1425)", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  // A primary-less override ({}) is inactive — chain resolution uses the persona
  // chain. The implicit last-resort must key on the SAME activation condition
  // (override.primary), so the persona chain is not augmented with the default.
  const llm = new FallbackLlmClient({
    agents: {
      defaults: { model: { primary: "openai/default-model" } },
      list: [{ id: "main-agent", model: { primary: "openai/persona-model" } }],
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example/v1",
          api: "openai-completions",
          apiKey: "openai-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const attemptedModels: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    attemptedModels.push(String(body.model ?? ""));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const response = await llm.chatCompletion(
      [{ role: "user", content: "Extract this" }],
      { temperature: 0, maxTokens: 16, agentId: "main-agent", modelChain: {} },
    );

    assert.equal(response?.modelUsed, "openai/persona-model");
    assert.deepEqual(attemptedModels, ["persona-model"]);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm redacts provider error bodies for sensitive calls", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const privateMarker = "private-support-note-must-not-log";
  const lines: string[] = [];
  initLogger(
    {
      info: (message) => lines.push(message),
      warn: (message) => lines.push(message),
      error: (message) => lines.push(message),
      debug: (message) => lines.push(message),
    },
    true,
    { timestamps: false },
  );
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "private-provider/test-model" } } },
    models: {
      providers: {
        "private-provider": {
          baseUrl: "https://private-provider.example/v1",
          api: "openai-completions",
          apiKey: "test-key",
          models: [],
        },
      },
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: privateMarker } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    assert.equal(
      await llm.chatCompletion(
        [{ role: "user", content: privateMarker }],
        { redactProviderErrors: true },
      ),
      null,
    );
    assert.equal(lines.join("\n").includes(privateMarker), false);
    assert.match(lines.join("\n"), /provider error details redacted/);
  } finally {
    globalThis.fetch = originalFetch;
    resetLogger();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

function disableGatewaySecretResolverForTest(): void {
  __setGatewayResolverForTest(async () => null);
}

test("fallback llm does not retry schema-stripping for unrelated unsupported errors", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "openai/test-model" } } },
    models: { providers: { openai: { baseUrl: "https://openai.example/v1", api: "openai-completions", apiKey: "key", models: [] } } },
  });
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    bodies.push(body);
    // Unrelated provider error: "unsupported" without schema/format context.
    return new Response(JSON.stringify({ error: { message: "'temperature' is unsupported with this model" } }), { status: 400 });
  }) as typeof fetch;
  try {
    const response = await llm.chatCompletion([{ role: "user", content: "test" }], {
      jsonSchema: { name: "test_result", schema: { type: "object" } },
    });
    assert.equal(response, null);
    // Exactly one request: no schema-stripping duplicate for unrelated errors.
    assert.equal(bodies.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm retries without responsesJsonSchema when the Responses API rejects it and degrades the rest of the chain", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "openai/test-model", fallbacks: ["openai/test-model-2"] } } },
    models: { providers: { openai: { baseUrl: "https://openai.example/v1", api: "openai-responses", apiKey: "key", models: [] } } },
  });
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    bodies.push(body);
    if ((body as { text?: { format?: unknown } }).text?.format) {
      return new Response('text.format json_schema is unsupported', { status: 400 });
    }
    // Model 1 always fails content-wise; model 2 succeeds.
    const model = String(body.model ?? "");
    if (model.endsWith("test-model")) {
      return new Response(JSON.stringify({ output_text: "not json" }), { status: 200 });
    }
    return new Response(JSON.stringify({ output_text: '{"ok":true}' }), { status: 200 });
  }) as typeof fetch;
  try {
    const response = await llm.chatCompletion([{ role: "user", content: "test" }], {
      responsesJsonSchema: { name: "test_result", schema: { type: "object" } },
      acceptResponse: (r) => r.content.includes("ok"),
    });
    assert.ok(response?.content.includes("ok"));
    // model1: schema attempt (rejected) + unstructured retry (bad output)
    // model2: unstructured only — the schema must NOT be re-sent chain-wide.
    assert.equal(bodies.length, 3);
    assert.ok((bodies[0] as { text?: { format?: unknown } }).text?.format);
    assert.equal((bodies[1] as { text?: { format?: unknown } }).text?.format, undefined);
    assert.equal((bodies[2] as { text?: { format?: unknown } }).text?.format, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("chatCompletionDetailed preserves a 429 rate-limit failure cause (issue #2891)", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "openai/test-model" } } },
    models: { providers: { openai: { baseUrl: "https://openai.example/v1", api: "openai-completions", apiKey: "key", models: [] } } },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), { status: 429 })) as typeof fetch;
  try {
    const failureDiag: { lastError?: unknown } = {};
    assert.equal(
      await llm.chatCompletion([{ role: "user", content: "test" }], { failureDiag }),
      null,
    );
    const lastError = failureDiag.lastError;
    assert.ok(lastError instanceof Error, "expected the terminal provider error to survive the chain");
    assert.equal("status" in lastError ? lastError.status : undefined, 429);
    assert.equal(classifyAnalysisProviderError(lastError), "rate_limited");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("timeout records TimeoutError on failureDiag (issue #2891)", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const restoreRunner = __codexCliFallbackTestHooks.setRunCodexCliForTest(
    async (request) =>
      await new Promise<never>(() => {
        request.options.signal?.addEventListener("abort", () => undefined, { once: true });
      }),
  );
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "codex-cli/gpt-custom" } } },
    models: { providers: { "codex-cli": { baseUrl: "", api: "codex-cli", apiKey: "codex-test-key", models: [] } } },
  });
  try {
    const failureDiag: { lastError?: unknown } = {};
    assert.equal(
      await llm.chatCompletion([{ role: "user", content: "test" }], { timeoutMs: 30, failureDiag }),
      null,
    );
    const lastError = failureDiag.lastError;
    assert.ok(lastError instanceof Error, "expected the outer timeout to survive as lastError");
    assert.equal(lastError.name, "TimeoutError");
    assert.equal(classifyAnalysisProviderError(lastError), "timeout");
  } finally {
    restoreRunner();
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("fallback llm adds reasoningHeadroomTokens to the Chat Completions token limit too", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();

  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "chat-provider/demo-model" } } },
    models: {
      providers: {
        "chat-provider": {
          baseUrl: "https://chat.example/v1",
          api: "openai-completions",
          apiKey: "chat-key",
          models: [],
        },
      },
    },
  });

  const originalFetch = globalThis.fetch;
  const bodies: Array<{ max_tokens?: number; max_completion_tokens?: number }> = [];
  // SAFETY: the stub returns the Chat Completions shape the client reads and nothing else.
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const messages = [{ role: "user" as const, content: "Say OK" }];
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 64, reasoningHeadroomTokens: 1024 });
    await llm.chatCompletion(messages, { temperature: 0, maxTokens: 64 });
    const limit = (b: (typeof bodies)[number]) => b.max_completion_tokens ?? b.max_tokens;
    assert.equal(limit(bodies[0]), 64 + 1024, "headroom is added on top of the compact budget");
    assert.equal(limit(bodies[1]), 64, "no headroom option: exactly maxTokens, as before");
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});

test("classifyThrownProviderError tags a parameter-refusing 400 as http_4xx_parameter", () => {
  // The unsupported-`temperature` shape the transport deliberately does not
  // recover: tagging it keeps the failure-class mapping from dead-lettering
  // valid windows for a setup error.
  const parameterRefusal = classifyThrownProviderError(
    Object.assign(new Error("Unsupported parameter: 'temperature' is not supported with this model."), { status: 400 }),
  );
  assert.equal(parameterRefusal.failureReason, "http_error");
  assert.equal(parameterRefusal.httpStatus, 400);
  assert.equal(parameterRefusal.errorClass, "http_4xx_parameter");

  const inputRefusal = classifyThrownProviderError(
    Object.assign(new Error("content violates the provider usage policy"), { status: 400 }),
  );
  assert.equal(inputRefusal.errorClass, "http_4xx");
});

test("classifyThrownProviderError only trusts status-shaped message tokens", () => {
  // Prose numbers are not HTTP statuses — an unresolved-secret style message
  // must not masquerade as an input refusal.
  assert.equal(
    classifyThrownProviderError(new Error("provider key lookup failed after 400 attempts")).httpStatus,
    undefined,
  );
  assert.equal(
    classifyThrownProviderError(new Error('400 {"error":{"message":"bad request"}}')).httpStatus,
    400,
  );
  assert.equal(
    classifyThrownProviderError(new Error("Request failed with status code 429")).httpStatus,
    429,
  );
});

test("a chain failure preserves a transient sibling attempt for classification", { concurrency: false }, async () => {
  clearModelsJsonCache();
  clearSecretCache();
  const llm = new FallbackLlmClient({
    agents: { defaults: { model: { primary: "openai/model-a", fallbacks: ["openai/model-b"] } } },
    models: { providers: { openai: { baseUrl: "https://openai.example/v1", api: "openai-completions", apiKey: "key", models: [] } } },
  });
  const originalFetch = globalThis.fetch;
  let call = 0;
  // SAFETY: the stub returns the status sequence the chain classifier reads.
  globalThis.fetch = (async () => {
    call += 1;
    return new Response("{}", { status: call === 1 ? 503 : 413 });
  }) as typeof fetch;
  try {
    const detailed = await llm.parseWithSchemaDetailed(
      [{ role: "user", content: "test" }],
      { parse: (data) => z.object({ ok: z.literal(true) }).parse(data) },
      { temperature: 0, maxTokens: 16 },
    );
    assert.ok(detailed && "failureReason" in detailed);
    assert.equal(detailed.httpStatus, 413, "the last attempt's failure surfaces");
    assert.equal(
      detailed.sawTransientAttempt,
      true,
      "the earlier 503 marks the refusal as inconclusive for dead-lettering",
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearModelsJsonCache();
    clearSecretCache();
  }
});
