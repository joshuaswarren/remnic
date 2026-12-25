---
"@remnic/plugin-openclaw": patch
---

The delegate shutdown tests fail when the worker stops without its shutdown report, instead of waiting for it forever. Tests only; no runtime behavior changes.

Stability: stable
