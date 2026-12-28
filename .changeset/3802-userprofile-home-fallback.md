---
"@remnic/core": patch
Stability: stable
---

Resolve `USERPROFILE` in `resolveHomeDir` when `HOME` is unset, so tests and Windows-style environments that only set `USERPROFILE` write `~/.remnic/tokens.json` under that home instead of the `os.homedir()` real-home fallback (#3802).
