# Sparse KV + DFlash2: raw receipts

> Status: **FAIL** on both model families that finished. This is a receipts directory, not a
> numbered teardown.

The benchmark asks whether NeuralSplice can reuse a cached prompt prefix and draft with
DFlash2 in the same request, run at least 2x as fast as a stock stateless `llama-server`, and
return exactly the same tokens. It lives in
[neuralsplice #625](https://github.com/joshuaswarren/neuralsplice/pull/625), which is still open.

## Result

Both arms get the same budget: four prompts, each a 4,096-token shared prefix plus a 256-token
suffix, 64 generated tokens, seed 0. Each arm runs every prompt four times, which makes 16
pairs. The hardware is a GitHub-hosted CPU runner with no GPU.

| Metric | Gemma 4 E2B | LFM3 1.7B | Needed to pass |
| --- | ---: | ---: | ---: |
| Speedup, prompt tokens included | 2.89x | 7.28x | 2x |
| 95% interval | 2.87x to 2.91x | 7.18x to 7.39x | low end above 1.8x |
| Pairs with identical output | 12 of 16 | 0 of 16 | 16 of 16 |
| Drafts accepted | 3 of 54 | 41 of 60 | at least 1 |
| Decode-only speed against stock | 0.94x | 0.95x | reported only |
| Stock server with its own prompt cache, pairs matching the baseline | 16 of 16 | 8 of 16 | reported only |

The Qwen3 job was cancelled before it wrote a report.

An earlier Gemma run used 128 generated tokens. It measured 2.21x with 14 of 16 pairs identical,
and it failed too.

## Limits

- **No sparse KV was tested.** `sparsity` is 0.0 in every report, so the whole prefix was
  reused and nothing was evicted.
- **No arm isolates DFlash2.** Nothing here runs the NeuralSplice path without the drafter. The
  stock prompt-cache control is untimed.
- **Four prompts per family.** The 16 pairs are repeats of those four.
- **CPU only.** The drafter shared cores with the target. This says nothing about a GPU.

## Raw reports

Each file is a byte-exact copy of the `report.json` in the CI artifact.

| Report | CI run | Harness commit |
| --- | --- | --- |
| [Gemma 4 E2B, 64 tokens](./gemma4-run-52664518945.report.json) | [52664518945](https://github.com/joshuaswarren/neuralsplice/actions/runs/52664518945) | `a58f8e168` |
| [LFM3 1.7B, 64 tokens](./lfm3-run-52664518945.report.json) | [52664518945](https://github.com/joshuaswarren/neuralsplice/actions/runs/52664518945) | `a58f8e168` |
| [Gemma 4 E2B, 128 tokens](./gemma4-run-52656198707.report.json) | [52656198707](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707) | `8f185a940` |

```text
89aea569406a16e2f80fbfe09b9698039521e3d160e859de1a6c7fb9c39b8e38  gemma4-run-52664518945.report.json
fb0563340303dd3b72c7e5f7b4c2ad8ad4e9417883c39132fd39c0fbefedabe0  lfm3-run-52664518945.report.json
c34780f7749a50ab5349c6cb91e6fcc0d34ac837d38009587df8f51efa09f58d  gemma4-run-52656198707.report.json
```

To check the table from the repository root:

```bash
jq '{target, verdict, reasons, speedup, ci95, parity, spec, decode, stock_cache_control}' \
  teardowns/sparse-kv-dflash2/*.report.json
```
