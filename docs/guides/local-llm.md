# Local LLM guide

Use Remnic's local LLM path when you want extraction, reranking, and selected helper flows to stay on an OpenAI-compatible endpoint you control.

This guide applies when `modelSource` is `plugin` (the parser default when the key is unset; new installs may be seeded with `gateway`). With `modelSource: "gateway"`, Remnic sends extraction/consolidation/rerank calls to the configured gateway agent chain instead, and `localLlm*` settings no longer control the primary extraction path.

## Fast start

If you want the preset first:

```jsonc
{
  "memoryOsPreset": "local-llm-heavy",
  "localLlmEnabled": true,
  "localLlmUrl": "http://localhost:1234/v1",
  "localLlmModel": "qwen2.5-32b-instruct",
  "localLlmFastEnabled": true,
  "localLlmFastModel": "qwen2.5-7b-instruct"
}
```

The preset seeds the broader advanced surface, but your explicit `localLlm*` values still win.

## Recommended split

Use the primary local model for slower tasks:

- extraction
- consolidation
- profile / identity consolidation

Use the fast local tier for short-turn helpers:

- rerank
- entity summary
- temporal-memory summaries
- compression-guideline refinement

## Key settings

| Setting | Why it matters |
|---------|----------------|
| `localLlmEnabled` | Master switch for Remnic's local inference path while `modelSource=plugin` |
| `localLlmUrl` | Base URL for the OpenAI-compatible endpoint |
| `localLlmModel` | Main local model ID |
| `localLlmFastEnabled` | Enables the smaller/faster local tier |
| `localLlmFastModel` | Model ID for the fast tier |
| `localLlmFallback` | If `true`, fail open to the gateway/cloud chain when the local endpoint is unavailable |
| `localLlmTimeoutMs` | Upper bound for heavier local requests |
| `localLlmFastTimeoutMs` | Lower bound for fast helper requests |
| `embeddingFallbackProvider` | Use `local` if you also want embedding fallback to stay local |

## Operational notes

- Keep `localLlmFallback=true` during bring-up unless you explicitly want hard failures.
- If the local server reports a smaller context window than the model supports, set `localLlmMaxContext`.
- If reranking feels slow, lower `rerankTimeoutMs` before changing the main extraction timeout.
- The local path is fail-open by default. If the endpoint disappears, Remnic should degrade rather than block the gateway.

## Dedicated extraction lane

By default every local LLM request shares one route: one request queue per client (one background request at a time), one set of process-wide concurrency permits (`localLlmMaxConcurrency`), one endpoint and one model name. On a model server that also serves other work, a single long or very large request — a summary or consolidation prompt of well over 100K tokens, for example — holds memory extraction back for as long as it runs, and a gateway that rate-limits or cools down that route answers extraction with the same 429.

`localLlmExtractionLaneEnabled` (default `false`) gives the `extraction` operation a lane of its own:

- **Own client.** Extraction no longer queues behind summaries and consolidation, and another operation's 400 cooldown or backend circuit does not switch it off.
- **Own concurrency permits.** `localLlmExtractionMaxConcurrency` (default `2`) caps extraction requests in flight. They are not counted against `localLlmMaxConcurrency` and do not wait for it. Set it to the capacity you reserved for extraction: requests above the cap wait inside Remnic instead of being sent and refused.
- **Own route (optional).** `localLlmExtractionUrl` and `localLlmExtractionModel` point the lane at a separate endpoint or a separate model name. Unset, the lane uses `localLlmUrl` and `localLlmModel`. Rate-limit backoff is tracked per endpoint and operation, so a 429 on either route never delays the other.

The lane has no credentials of its own. It sends the shared `localLlmApiKey` (unless `localLlmAuthHeader` is `false`) and `localLlmHeaders` to `localLlmExtractionUrl` as well, also when that is a different host, so point it only at a server you trust with them.

Only the `extraction` operation moves. Judge, faithfulness, proactive, summary and consolidation requests stay on the shared route.

```jsonc
{
  "localLlmUrl": "http://localhost:4000/v1",
  "localLlmModel": "general-model",
  "localLlmExtractionLaneEnabled": true,
  "localLlmExtractionModel": "extraction-model",
  "localLlmExtractionMaxConcurrency": 2
}
```

Behind a gateway such as LiteLLM, give extraction its own model name backed by its own deployment: rate limits and cooldowns are tracked per model group there, so traffic on the general model name cannot exhaust or cool down the extraction one. If both names point at the same physical server, also limit how many slots each may use on the gateway or the server — the lane isolates Remnic's side and the route, it cannot create capacity the server does not have. The lane model should have the same context window as `localLlmModel`, or set `localLlmMaxContext`; extraction prompts are sized for the lane's model.

## Custom OpenAI-compatible endpoint (self-hosted)

If you run a single OpenAI-compatible server (vLLM, Ollama, LM Studio, etc.) that serves both chat completions and embeddings, you can point everything at it with just `openaiBaseUrl`:

```jsonc
{
  "openaiBaseUrl": "http://localhost:8005/v1",
  "openaiApiKey": "dummy",
  "embeddingFallbackEnabled": true,
  "embeddingFallbackProvider": "openai"
}
```

Remnic routes extraction, consolidation, and embedding requests to your endpoint. The embedding path appends `/embeddings` to `openaiBaseUrl` automatically.

### Separate chat and embedding models

If your chat model and embedding model live on different servers, use `openaiBaseUrl` for chat and the `localLlm*` settings for embeddings:

```jsonc
{
  "openaiBaseUrl": "http://localhost:8005/v1",
  "openaiApiKey": "dummy",
  "localLlmEnabled": true,
  "localLlmUrl": "http://localhost:8006/v1",
  "localLlmModel": "bge-m3",
  "localLlmApiKey": "dummy",
  "embeddingFallbackEnabled": true,
  "embeddingFallbackProvider": "local"
}
```

### Docker networking

When running OpenClaw in Docker and the LLM server on the host, use `host.docker.internal` instead of `localhost`:

```jsonc
{
  "openaiBaseUrl": "http://host.docker.internal:8005/v1",
  "openaiApiKey": "dummy"
}
```

## When not to use it

- If you do not have a stable local endpoint yet, start with `memoryOsPreset: "balanced"`.
- If you want the lowest moving-part count, start with `conservative` and leave local inference disabled until the rest of the install is stable.
