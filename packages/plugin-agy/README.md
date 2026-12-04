# @remnic/plugin-agy

Native [Antigravity CLI (agy)](https://antigravity.google) plugin for [Remnic](https://github.com/joshuaswarren/remnic) memory. Wires Antigravity's lifecycle hooks, MCP server, skills, and the `memory-review` subagent into a running Remnic daemon so every Antigravity session gets persistent long-term memory automatically.

Website: <https://remnic.ai> - Source: <https://github.com/joshuaswarren/remnic> - Docs: <https://remnic.ai/guides/>

## Install

1. **Start a Remnic daemon** (`remnic daemon start`) and mint a bearer token:

    ```bash
    remnic token generate agy-cli
    ```

    The token is stored in `~/.remnic/tokens.json` and is picked up automatically by both the hook runner and the MCP proxy — no secrets are written into plugin files.

2. **Run the install preflight.** It applies the same daemon-URL checks the
   MCP proxy enforces at startup, so a config that would leave the
   remember/recall tools dead fails before the install reports green:

    ```bash
    node install-preflight.cjs
    ```

    A non-loopback plain-`http://` daemon URL exits non-zero and names the
    `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` opt-in; loopback and `https://`
    addresses pass silently.

3. **Install the plugin** from this repository (Antigravity loads plugins from git
   URLs or local folders):

    ```bash
    agy plugin install --local /path/to/remnic/packages/plugin-agy
    ```

    or from the published package / a git source per `agy plugin install --help`.

4. **Optional — remote daemon.** To point hooks and MCP at a shared daemon
   instead of `localhost:4318`, export before launching Antigravity:

    ```bash
    export REMNIC_DAEMON_URL="https://remnic.example.com:4318"
    ```

    Plain `http://` is refused by the MCP proxy for non-loopback hosts because
    the bearer token travels with every request; use `https://` or a loopback
    address. On a trusted LAN/Tailscale link you can opt in explicitly with
    `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` — the proxy then warns on stderr and
    proceeds. The lifecycle hooks apply the same gate: a non-loopback
    `http://` daemon URL disables the daemon (recall/observe/flush no-op with
    an explanatory stderr line) unless `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` is
    set, in which case they warn and proceed. Migration for existing
    remote-http installs: switch `REMNIC_DAEMON_URL` to `https://` or a
    loopback address, or export `REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1` in the
    host session's environment on a trusted network.

## What ships

| File / dir | Purpose |
|---|---|
| `plugin.json` (+ `.agy-plugin/plugin.json`) | Plugin manifest (agy reads the root one) |
| `install-preflight.cjs` | Pre-install daemon-URL check — fails before a green install that would ship dead MCP tools |
| `hooks.json` | `SessionStart`, `PreInvocation`, `PostToolUse`, `Stop` hook wiring |
| `hooks/bin/remnic-agy-hook.cjs` | Thin per-host config for the shared hook runner |
| `hooks/bin/remnic-hook-core.cjs` | Shared cross-platform hook runner (synced from `scripts/hook-runner/`) |
| `mcp-server-stdio/server.js` | stdio↔HTTP MCP proxy with token-store fallback |
| `mcp_config.json` | MCP server registration (`remnic` → stdio proxy) |
| `skills/` | `remnic-recall`, `remnic-remember`, `remnic-search`, `remnic-status`, `remnic-entities`, `remnic-memory-workflow` |
| `agents/memory-review.md` | Subagent that audits and curates project memories |
| `rules/AGENTS.md` | Workspace rule: recall before work, store after |

## What you get at runtime

 - **Auto-recall** on `SessionStart` and every `PreInvocation` — relevant
   memories are injected into context before the first turn and each prompt.
 - **Auto-observe** — the hook runner tails the session transcript and posts new
   user/agent/tool-activity deltas to `/engram/v1/observe`, so the shared
   memory corpus learns from Antigravity work, not just file edits. Observations
   are triggered on file-mutating tools (`write_to_file`, `replace_file_content`,
   `multi_replace_file_content`, `run_command`) and on every `Stop` (turn end),
   which also drains any unobserved tail (the shared session-end path
   flushes the tail and marks the session done; a later `SessionStart`
   clears the marker so the resumed session observes again). Transcript source: the `transcriptPath`
   from the hook payload when present (agy passes it), else `AGY_TRANSCRIPT_DIR`,
   parsed per `transcriptFormat` (ATIF when agy writes ATIF JSON, JSONL otherwise).
 - **LCM coordination** — no compaction hook exists on agy, so there is no
   pre-compact flush here; the daemon-side extraction pipeline picks up buffered
   observations on its own schedule.
- **Memory skills** — `/remnic:remnic-recall`, `/remnic:remnic-search`,
  `/remnic:remnic-remember`, `/remnic:remnic-entities`,
  `/remnic:remnic-status`, `/remnic:remnic-memory-workflow`.
- **MCP tools** — the full Remnic tool surface (`mcp__remnic__*`) for
  on-demand recall, store, search, and entity lookups.
- **Cross-agent sharing** — the same memory store is shared with every other
  Remnic-connected agent (Claude Code, Codex, omp, OpenClaw, etc.).

## Hook credentials

The hook runner resolves its bearer token independently of the MCP proxy, in
this order:

1. `~/.remnic/tokens.json`, then legacy `~/.engram/tokens.json` — the
   `agy-cli` connector entry first, then `agy`, then `openclaw`.
2. `OPENCLAW_REMNIC_ACCESS_TOKEN`, `REMNIC_AUTH_TOKEN`,
   `OPENCLAW_ENGRAM_ACCESS_TOKEN`, `ENGRAM_AUTH_TOKEN` env vars.
3. `REMNIC_DAEMON_URL`/`ENGRAM_DAEMON_URL` (or `REMNIC_HOST`/`REMNIC_PORT`)
   selects the daemon; default `http://127.0.0.1:4318`.

The MCP proxy resolves credentials the same way (env first, then the token
store), so one `remnic token generate agy-cli` covers both paths.

## Transcript resolution

Antigravity CLI (agy) does not pass `transcript_path` in hook payloads. The runner prefers the payload's `transcriptPath` (agy sends it), else derives
it from `session_id`:

1. `$AGY_TRANSCRIPT_DIR/<session_id>.json`
2. `$XDG_DATA_HOME/agy/cli/transcripts/<session_id>.json`
   (default `~/.local/share/agy/cli/transcripts`)
3. `~/Library/Application Support/agy/cli/transcripts/<session_id>.json`
   (macOS)

Set `AGY_TRANSCRIPT_DIR` only if your transcripts live elsewhere; when agy
writes conversation state elsewhere (SQLite store, no per-session JSON), set it
to a directory you control or leave observation to hook-payload text.

## Notes and limitations

- Plugin hooks are best-effort and fail open — a Remnic outage never blocks a
  Antigravity session; recall/observe simply no-op until the daemon is back.
 - `Stop` fires per turn (including model stops), not only at conversation
   close; each firing drains the unobserved tail through the shared session-end
   path, and a later `SessionStart` clears the done marker for the resumed
   session. `Stop` may not fire in Antigravity Cloud sessions; the daemon-side
   extraction pipeline picks up buffered observations on its own schedule
   regardless.
- Observation covers user prompts, agent messages, and tool calls/results
  rendered from the ATIF transcript (bounded per message). It is not a
  verbatim transcript upload.
