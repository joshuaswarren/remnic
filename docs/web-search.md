# Web search

Remnic can search the live web for information its memory does not hold.
[Exa](https://exa.ai) is the default provider.

## Setup

Set `EXA_API_KEY` in the environment of the process that runs Remnic (the MCP
server, daemon, or CLI). The key is read from the environment only: there is no
config field for it, and it is never logged or returned.

```bash
export EXA_API_KEY=your-exa-key
```

```json
{
  "webSearch": { "enabled": true, "provider": "exa" }
}
```

Both settings shown are the defaults.

## What uses it

- **`remnic.web_search` MCP tool** (alias `engram.web_search`). Arguments:
  `query` (required), `limit` (1-25, default 5), `includeDomains`,
  `excludeDomains`. Results are returned to the agent and are not stored.
- **Enrichment.** With `enrichmentEnabled: true` and
  `enrichmentWebSearchEnabled: true` (default `false`), `remnic enrich` looks
  each entity up with Exa. Accepted snippets are stored as memories and their source
  URLs are written to the enrichment audit log. Without web search, enrichment
  uses the configured `searchBackend`, which may be remote.

## Privacy

Queries leave your machine and go to Exa. For enrichment the query is the entity
name and type, which can include names of people. Enrichment web lookups are
opt-in: set `enrichmentWebSearchEnabled: true` to enable them. Set
`webSearch.enabled` to `false` to stop Exa lookups even when `EXA_API_KEY` is
set for other tools.
Enrichment then queries the configured `searchBackend`, so it stays on your
machine only if that backend is local.

Web results are untrusted content. Review what enrichment stored with
`remnic enrich audit`.

## Tool results

| `status` | Meaning |
|----------|---------|
| `ok` | `results` holds `url`, `title`, `snippet`, and, when known, `publishedDate` and `author`. |
| `disabled` | No key or `webSearch.enabled: false`. `message` says which. |
| `error` | The search failed (HTTP status, timeout after 15 seconds, or unreadable response). |

## Adding a provider

Implement `WebSearchBackend` from
`packages/remnic-core/src/web-search/types.ts`, register it in
`web-search/index.ts` with the environment variable that holds its key, and add
its id to `WEB_SEARCH_PROVIDERS` and the plugin manifest.
