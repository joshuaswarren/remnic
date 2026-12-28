---
"@remnic/core": patch
"@remnic/plugin-openclaw": patch
---

Speed up the FAISS sidecar's default embedding path for conversation recall and indexing. NumPy replaces the per-coordinate Python loop while producing the same float32 vectors, so existing indexes remain compatible.

Stability: stable
