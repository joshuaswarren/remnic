---
"@remnic/core": minor
---

Add an optional, fail-open HTTP `/v1/rerank` fast path (`tryHttpRerank`, `RERANK_HTTP_SNIPPET_CHARS`) inside `rerankLocalOrNoop` for Cohere/Jina/vLLM/Hailo-10H compatible local rerank endpoints. Configured via `opts.rerankUrl` / `REMNIC_RERANK_URL` and `opts.rerankModel` / `REMNIC_RERANK_MODEL` (default `"hailo-rerank"`), with bounded timeout, strict full-coverage response validation, cache integration, and automatic fallback to `local.chatCompletion` on any error. Zero behavior change when unset.

Stability: stable
