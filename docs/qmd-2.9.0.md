# QMD 2.9.0 for Remnic

Remnic's supported QMD install reports `2.9.0` from `qmd --version`. Stock
`npm install -g @tobilu/qmd@2.9.0` prints the same string and is not the
binary this tree expects. The install is the `v2.9.0` tag of
[tobi/qmd](https://github.com/tobi/qmd) plus the patches in this repo.

| | |
| --- | --- |
| Tag `v2.9.0` | `aa247d0ee2e5dc3b83e1270714c0f06ca94e2514` — the commit the autopatcher checks out; the shipped patches were verified to apply cleanly on it |
| Release commit | `2ca179db532c7e73071efda43aebab511b328ac5` (`release: v2.9.0`); the tag adds four test-only commits on top, none of which touch `src/llm.ts` patch context |
| `package.json` version | `2.9.0` |
| Patches | `docs/patches/qmd-2.9.0-stdio-stdout.patch`, `docs/patches/qmd-2.9.0-vram-padding.patch`, `docs/patches/qmd-2.9.0-mcp-cancel.patch` (includes the test-mock updates), `docs/patches/qmd-2.9.0-search-plan.patch`, `docs/patches/qmd-2.9.0-mmap.patch` |

Do not track floating `main`. Do not open a pull request or issue on tobi/qmd
for these patches from this tree; the patches are written so they can be
sent upstream later.

`qmdSupportedVersion` is `"2.9.0"` because that is what `qmd --version`
prints (the build appends `(<sha>-dirty)`; the parser reads the semver).
The preflight cannot tell stock npm 2.9.0 from this tag by version string
alone, so Remnic also checks the patch markers in the installed `dist/`
bundles (see "Automatic patching" below). `qmdAutoUpgradeEnabled` stays
off by default; when it is on, Remnic never runs `npm install -g
@tobilu/qmd` for a supported version of 2.8.3 or later — that would drop
the cancel patch, the stdout fix, and the VRAM padding knob. Instead it
runs the autopatcher, which builds this tag plus the patches and installs
the result globally.

Older QMD installs still work, including the 2.8.3 pinned build
(`docs/qmd-2.8.3.md`). Remnic omits flags the probed version does not have.
`--format json` stays gated at 2.5.3+. The stdio client still sends MCP
protocol `2024-11-05`; `@modelcontextprotocol/core` 2.4.0 still lists that
version in `SUPPORTED_PROTOCOL_VERSIONS`.

## What this build takes

24 commits sit between the old pin `93d211f` (the 2.8.3-era commit) and tag
`v2.9.0`. Everything the 2.8.3 doc lists under "on the pinned commit, after
the tag" — the per-collection vector index (#983), the partitioned
`qmd cleanup` repack, collection-scoped vector scan — is now inside the tag.
The install is the tag, not a stack of backports.

Highlights in the delta:

- `ab589cb` Harden concurrent indexing and MCP lifecycle: crash-recoverable
  embed lock, the #938 idle-unload race fix (an idle unload can no longer
  free a context under an in-flight embed or rerank), and a bounded 5s
  shutdown that aborts admitted work instead of hanging.
- `node-llama-cpp` 3.20.0 → 3.22.3. This is why the VRAM padding patch
  exists: the host's llama.cpp now reports memory differently and Remnic's
  `QMD_VRAM_PADDING_MB` knob has to reach `getLlama()`.
- `@modelcontextprotocol/server` 2.0.0 → 2.4.0. Stdio still accepts a
  2024-11-05 client; the negotiated revision list is unchanged for that
  version.
- Optional TypeSafe System One reranking (`src/jev.ts`), OpenAI-compatible
  remote embeddings (`src/remote-embed.ts`), and per-collection document
  processors (`src/processors.ts`, `src/processor-store.ts`). Remnic does
  not enable any of them; the defaults are unchanged.
- MCP trust now also gates project-local rerank options and model URIs at
  startup. Remnic does not ship a project-local `.qmd/index.yml`.
- Upstream now threads the MCP request abort signal into search: the `query`
  tool passes `ctx.mcpReq.signal` through `store.search` → `rerank`. Stock
  2.9.0 still scores rerank documents with `rankAll()` in chunks, so a
  cancel waits for the whole chunk. The cancel patch below is what makes the
  signal stop between documents.

## What this tree does not take

- No install of floating `main`, and no cherry-pick of the 2.9.0 delta onto
  the old pin.
- No prefix-reuse rerank, no batch-size change, no thread-count change.
- No second Remnic rerank cache. `llm_cache` already stores the score.
- No smaller reranker and no flag. Defaults stay `qwen3-reranker-0.6b` Q8.
- No remote MCP client. `qmdDaemonUrl` is still only a boolean that turns on
  the local stdio child.
- No use of the new System One reranker, remote embeddings, or collection
  processors. They are opt-in upstream and stay off.
- No change to Remnic's MCP protocol version.

## Cancel, #971, and VRAM padding

Remnic already writes `notifications/cancelled` and does not wait for a
result, and it does not kill the child. Upstream 2.9.0 carries the signal
into `LlamaCpp.rerank`, but the stock body still calls `rankAll()` on fixed
chunks, so the abort is only observed between chunks. `qmd-2.9.0-mcp-cancel.patch`
replaces the chunk fan-out with the same shared-cursor `rank()` loop the
2.8.3 patch used: a cancel stops between documents, an in-flight `rank()`
finishes, and the call throws `AbortError` without returning a partial
ranking. The patch also updates `test/llm.test.ts` — the rerank-dedup and
fewer-active-contexts tests mocked `rankAll`, so they now mock `rank()` and
still assert each distinct text is scored once and that both active
contexts take work. `rank()` and `rankAll()` share
`_evaluateRankingForInput` in node-llama-cpp 3.22.3, so a document that
finishes has the same score either way.

`qmd-2.9.0-stdio-stdout.patch` is still #971. `withNativeStdoutRedirectedToStderr`
replaces `process.stdout.write` for the whole `import("node-llama-cpp")` and
`getLlama()` call. The MCP SDK writes one JSON-RPC message per
`stdout.write`. A `status` or `query` reply that finishes while the model is
loading lands on stderr, and the client waits forever. The model is disposed
after five idle minutes, so every later semantic query that reloads it opens
the window again. The patch leaves a chunk that starts with `{"jsonrpc":`
(the 11 bytes `7b 22 6a 73 6f 6e 72 70 63 22 3a`) on the original stdout,
including the boolean backpressure return. Native progress is not JSON-RPC
and still goes to stderr.

`qmd-2.9.0-vram-padding.patch` is new for this pin. node-llama-cpp 3.22.3's
`getLlama()` accepts a `vramPadding` option; the patch reads
`QMD_VRAM_PADDING_MB` (MiB) in `LlamaCpp.loadLlamaRuntime`, warns and
ignores an invalid value, and lists the variable in `qmd doctor`'s
environment report. The production host sets `QMD_VRAM_PADDING_MB=512`
beside `QMD_LLAMA_GPU=cuda` and `QMD_RERANK_CONTEXT_SIZE=1024`.

`qmd-2.9.0-mmap.patch` makes every QMD connection map up to 2 GB of the database
file into memory, which is SQLite's limit; the rest of a larger file is read as
before. The map shares the system's file cache, so the process shows more resident
memory while its own memory stays the same. Set `QMD_SQLITE_MMAP_SIZE=0` to turn
it off, or to a number of bytes to map less. Turn it off when the index is on a
disk that can disappear: a read error on a mapped file ends the process, where a
normal read returns an error. It is off by default on Windows.

#938's idle-unload race is fixed upstream in this tag, so the local
workaround the 2.8.3 host build carried is no longer needed. A Mac Studio
running `qmd mcp` on Metal should be re-checked on this build; no
`QMD_FORCE_CPU` default ships either way.

## Automatic patching

Remnic ships an idempotent autopatcher (`qmd-patched-build`) so every user
reaches this build without the manual steps above. It probes the `qmd`
binary on `PATH`, reads the installed package's `dist/` bundles for the
five patch markers (`QMD_VRAM_PADDING_MB`, `isJsonRpcStdoutChunk`, the
rerank abort path, the remote-vector check in `dist/store.js`, and the memory
map in `dist/db.js`), and only when a marker is missing does it clone
the pinned tag, apply `patches/qmd-2.9.0-*.patch` (shipped inside
`@remnic/core`), `npm pack`, and `npm install -g` the tarball. A build
that already carries every marker is a no-op, so fresh installs and
2.8.3 → 2.9.0 upgrades take the same path.

The autopatcher runs from these surfaces:

- `openclaw engram qmd status` — probe only; prints version, package dir,
  and per-marker state (`--json` for machines). Exit 1 when unpatched.
- `openclaw engram qmd upgrade` — run the autopatcher now; it verifies the
  post-install markers and rolls back — reverting applied patches on a
  mismatch, or reinstalling the previous release — when verification fails.
  `patch` is a kept alias. `--dry-run` prints the plan without changing
  anything. The standalone CLI exposes the same verbs as
  `remnic qmd status|upgrade|patch`.
- `openclaw engram doctor` — a `qmd_patched_build` check warns when the
  installed build lacks the markers and names the fix.
- `openclaw engram setup` — reports `qmd.patchedBuild` and adds a next
  step when the build is stock.
- `postinstall` — `@remnic/core`'s install script probes and patches when
  needed. It never fails the install; set `REMNIC_QMD_AUTOPATCH=0` to opt
  out, and it skips under `CI`.

With `qmdAutoUpgradeEnabled`, the same autopatcher replaces the stock
`npm install -g` path for every supported version ≥ 2.8.3, including the
case where the installed version already equals `qmdSupportedVersion` but
the markers are missing. An explicitly configured `qmdPath` is never
touched — patch that install by hand or repoint `qmdPath`.

The build needs `git`, `npm`, and network access to github.com; it takes
a few minutes the first time. The scratch tree lives under
`~/.cache/remnic/qmd-patched/` and is removed after a successful install.

## Install

Stop QMD first, including Remnic, so nothing has the index open. Back up
before the new binary's first start even though the index format is
unchanged — the embed lock and shutdown paths are new.

```bash
# QMD_INDEX is the host's QMD index, often ~/.cache/qmd/index.sqlite, with
# the -wal and -shm next to it. Set it to the real path before anything else,
# and stop here if the file is missing. Stop writers before the copy.
QMD_INDEX="${QMD_INDEX:-$HOME/.cache/qmd/index.sqlite}"
[ -f "$QMD_INDEX" ] || { echo "no QMD index at $QMD_INDEX; set QMD_INDEX" >&2; exit 1; }
cp -a "$QMD_INDEX" "$QMD_INDEX.before-2.9.0"
cp -a "$QMD_INDEX-wal" "$QMD_INDEX.before-2.9.0-wal" 2>/dev/null || true
cp -a "$QMD_INDEX-shm" "$QMD_INDEX.before-2.9.0-shm" 2>/dev/null || true

git clone https://github.com/tobi/qmd.git
cd qmd
git fetch --depth 1 origin aa247d0ee2e5dc3b83e1270714c0f06ca94e2514
git checkout --detach aa247d0ee2e5dc3b83e1270714c0f06ca94e2514
git apply /path/to/remnic/docs/patches/qmd-2.9.0-stdio-stdout.patch
git apply /path/to/remnic/docs/patches/qmd-2.9.0-vram-padding.patch
git apply /path/to/remnic/docs/patches/qmd-2.9.0-mcp-cancel.patch
git apply /path/to/remnic/docs/patches/qmd-2.9.0-search-plan.patch
git apply /path/to/remnic/docs/patches/qmd-2.9.0-mmap.patch
npm install
npm run build
npm pack
npm install -g ./tobilu-qmd-2.9.0.tgz   # a copy; `npm install -g .` would only link this checkout
qmd --version   # prints 2.9.0
```

The five patches apply in any order. The first three touch disjoint regions of
`src/llm.ts` plus `src/cli/qmd.ts` and `test/llm.test.ts`; the search-plan patch
touches `src/store.ts` and `src/metadata-store.ts`, and the memory-map patch
`src/db.ts`.

Install the tarball, not the directory: `npm install -g .` links the global
package to the checkout, and deleting or moving the checkout leaves `qmd`
dangling. A git fork is the same checkout with the patches applied; Remnic's
auto-upgrade installs only the pinned tag plus patches (see below), never a
git URL — the version parser accepts only semver.

Restart the host so Remnic respawns `qmd mcp`. Then:

```bash
qmd trust          # only if update hooks, out-of-project paths, or custom model URIs are skipped
qmd cleanup        # prints occupancy; repacks the partitioned table when it is under 90%
```

The managed build on jarvis-ml lives at
`/opt/jarvis-ml/fast/qmd-managed-v2.9.0-20261220` and `~/.npm-global/bin/qmd`
execs its `dist/cli/qmd.js` under the mise Node 22.22.0. The previous
2.8.3 launcher is kept beside it as `qmd.2.8.3-45ebdf56-fallback`.

## Rollback

The index format did not change between the 2.8.3 pin and this tag, so
stock 2.9.0 can read the same file — but it lacks the patches, so recall
cancellation, stdout safety, and VRAM padding would silently degrade.
Rolling back to the previous Remnic build means restoring both the binary
and, if the first 2.9.0 start already ran, nothing else: take the
`.before-2.9.0` copy only if the new binary misbehaves.

```bash
# stop Remnic and qmd first
# restore the 2.8.3 launcher (jarvis-ml layout):
cp ~/.npm-global/bin/qmd.2.8.3-45ebdf56-fallback ~/.npm-global/bin/qmd
# or install the old pinned build per docs/qmd-2.8.3.md
# if the index was touched and you want the pre-upgrade bytes:
rm -f "$QMD_INDEX-wal" "$QMD_INDEX-shm"
cp -a "$QMD_INDEX.before-2.9.0" "$QMD_INDEX"
cp -a "$QMD_INDEX.before-2.9.0-wal" "$QMD_INDEX-wal" 2>/dev/null || true
cp -a "$QMD_INDEX.before-2.9.0-shm" "$QMD_INDEX-shm" 2>/dev/null || true
```

Cost: the copy is the size of the index (the production store is multiple
GB). Every index write after the first open of the new binary is dropped
when the copy is restored. Take the backup before the first start, not
after.

## Verification on jarvis-ml (2026-12-20)

- `qmd --version` → `qmd 2.9.0 (aa247d0-dirty)` under Node 22.22.0.
  (`/usr/local/bin/node` 22.13.1 segfaults this build and the old one;
  the launcher pins the mise Node for that reason.)
- `tsc -p tsconfig.build.json --noEmit` clean.
- MCP stdio `initialize` + `tools/call query` → hybrid recall results with
  scores, under `QMD_LLAMA_GPU=cuda QMD_VRAM_PADDING_MB=512
  QMD_RERANK_CONTEXT_SIZE=1024` on the RTX 3090.
- MCP HTTP `POST /mcp` `tools/call query` → HTTP 200 with the same result
  shape (sessionless mode; `mcp-session-id` was not required).
- The first three patches were also applied in order to a pristine `v2.9.0`
  worktree and the resulting `src/` and `test/` trees are byte-identical to
  the built tree.
