---
"@remnic/core": patch
---

Exports and imports now agree on which files under `state/` belong to one machine.

- Importing a capsule with `--mode overwrite`, merging one with `prefer-source`, or running `import --conflict overwrite` could replace the version logs under `state/` with shorter ones. The memory version then went backwards, and a running process could keep serving memories from before the import. Imports no longer write these logs.
- `import` (json, sqlite and md) now tells running processes that memories changed. Before, a process that had already read the store kept serving the old memories until the next write.
- `export --format json` and `--format sqlite` no longer stop at the SQLite databases of a live memory directory. They leave them out, as capsule export does. `export --format md` and `backup` still copy them.
- Capsules from earlier versions can no longer bring another machine's lock files or pending ledger rows. Import and merge list such files as skipped with the new reason `node-local`.

Stability: stable
