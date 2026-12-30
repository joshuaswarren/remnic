# Teardown #4 — Sparse KV reuse and DFlash2 on Gemma 4

> 2026-12-30 · [Raw-receipt teardowns](../README.md) · NeuralSplice PR #625

## Claim

With half the shared prefix resident, Gemma 4 matched stock on all four pairs
but delivered **0.484× stock throughput** and accepted **0 of 8** DFlash2 drafts.
The earlier **2.207×** result counted the entire prompt at zero eviction and
changed two of 16 output sequences.

## Scope

This audit tests prefix reuse, not arbitrary sparse attention. It pairs a new,
smaller CPU experiment with the original Gemma 4 report. Hardware, prompt length
and generation budget differ, so the change in speed cannot be attributed to
eviction alone.

## Audit log (primary sources)

- [NeuralSplice #625](https://github.com/joshuaswarren/neuralsplice/pull/625),
  pinned at `8f185a9407fb853336de9bfe979d9f3a5703e1d8`:
  [root restore and managed decode](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/layer-splice/native/splice-core/src/door.zig#L1164-L1322),
  [ABBA harness](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/benchmarks/aba_sparse_spec.py),
  [prompt generator and bootstrap](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/benchmarks/aba_kv_reuse.py).
- [Workflow and weight pins](https://github.com/joshuaswarren/neuralsplice/blob/8f185a9407fb853336de9bfe979d9f3a5703e1d8/.github/workflows/sparse-spec-bench.yaml):
  both arms use [llama.cpp `fb8774a`](https://github.com/ggml-org/llama.cpp/tree/fb8774a79f7138415cb6d48d5fc85c632bfcdc0f),
  patched only for the NeuralSplice worker. [run.py](run.py) checks both GGUFs
  against their SHA-256 digests before starting inference.

| GGUF | SHA-256 |
| --- | --- |
| `gemma-4-E2B-it-Q4_0.gguf` | `8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52` |
| `gemma-4-e2b-it-dflash2-Q8_0.gguf` | `6fee6aed5c650ee17289e63c30c79cdad8e7ac013eff64a5076d3f5110fd6e6b` |

## Method

1. Tokenize two seed-0 synthetic prompts once on stock llama-server. Each has
   512 shared and 256 private tokens. Request 32 greedy tokens. Warm each arm
   once on the last prompt; exclude warm-ups from the measurements.
2. Run A–B–B–A, both prompts each time. A is stock `/completion` with
   `cache_prompt=false`. B leases the first 256 tokens, re-evaluates the other
   512, then drafts with DFlash2 (`--managed-decode --spec-k 2`). Match A and B
   by block, half and prompt. Compare raw output IDs, not text.
3. Restart the worker and door without the drafter or managed decode. Run C
   with the same lease, warm-up, prompts and generation budget as B. C is a
   separate control, not part of the paired speed estimate.
4. Effective tok/s is `(input tokens + actual output tokens) / request seconds`.
   Report the arithmetic mean per arm, but use the geometric mean of **paired**
   B/A ratios for speedup. Resample the pairs 2,000 times (seed 0) for the
   percentile interval. Decode-only rates divide generated tokens by stock
   `predicted_ms` or managed draft + verify + commit `decode_us`, converted to
   seconds. These timers cover different engine operations.

## Receipts

### Fixed-budget ablation: 50% eviction

[Raw receipt](receipt.json) · SHA-256
`977e762ee329556cb2570484828cbe7c2acc34f319498d356e68c764dc751c2d`
· [Replay stdout](receipts.log)

The receipt contains both 768-token inputs, all twelve measured responses
as token IDs, per-request timings and counters, and the upstream A/B summary.
The x86-64 Linux host reported an AMD FX-8370, six online CPUs and 18 GiB
of RAM. Each engine used four threads, an 8,192-token context and no GPU.

| Arm | Input tokens | Evaluated prompt tokens | Generated | Identical to A | Effective tok/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| A: stock | 3,072 | 3,072 | 128 | reference | 20.466 |
| B: half lease + DFlash2 | 3,072 | 2,048 | 128 | 4/4 | 9.881 |
| C: half lease only | 3,072 | 2,048 | 128 | 4/4 | 11.655 |

> **Honest negative result:** Both lease arms skipped 1,024 prompt evaluations
> and still lost to stock. B/A was 0.484× (bootstrap 95% interval 0.445–0.527×).
> Decode alone fell from 3.636 to 3.491 tok/s (0.960×).

### Archived run: no eviction

[Run 52656198707, attempt 1](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707/attempts/1)
used a four-core x86-64 GitHub-hosted Ubuntu 24.04 CPU runner (four threads,
AVX2, no GPU). The [Gemma job](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707/job/162953125215)
ran two ABBA blocks of four seed-0 prompts: 4,096 shared + 256 private tokens,
128 generated, **zero eviction**. All 4,096 shared tokens stayed resident.

- [Gemma ZIP](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707/artifacts/18203597018)
  SHA-256 `092b01a1d062e72de27e9e35d88347f6597acb960df06874bfc3449fdbbe5d73`.
- [Unmodified report.json](gemma4.json) SHA-256
  `c34780f7749a50ab5349c6cb91e6fcc0d34ac837d38009587df8f51efa09f58d`.
  It records the prompt hash, not individual requests. The paired **2.207×**
  (95% interval 2.189–2.225×) is quoted, not reconstructed from arm means.
  The replay recomputes decode throughput from the recorded totals.

| Arm | Evaluated prompt tokens | Generated | Effective tok/s | Decode tok/s |
| --- | ---: | ---: | ---: | ---: |
| Stock | 69,632 | 2,048 | 96.011 | 10.603 |
| Full lease + DFlash2 | 4,096 | 2,048 | 211.953 | 10.034 |

## honest_negative_results

- **The sparse run failed despite matching outputs.** All four B requests
  restored the root, but no draft was accepted. The harness requires at least
  one acceptance, exact outputs, ≥2× effective throughput and a 95% lower
  bound above 1.8×. Its `parity_verdict` includes the mechanism checks.
- **The cause is inconclusive.** C was faster than B but ran separately,
  after ABBA. Two synthetic prompts repeated on a shared CPU cannot isolate
  the drafter's overhead or establish a general slowdown.

- **The original run failed.** Only 14/16 pairs matched and just 2/84 drafts
  were accepted. A fast prefill does not compensate for changed outputs.
- The original [LFM3](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707/artifacts/18203659961)
  and [Qwen3](https://github.com/joshuaswarren/neuralsplice/actions/runs/52656198707/artifacts/18204905612)
  jobs were cancelled without reports. Neither experiment establishes
  three-family parity, a GPU speedup or performance on natural prompts.

## Reproduce

From the Remnic root, Python 3.11+ with no packages, downloads or model server:

```bash
./teardowns/sparse-kv-dflash2/run.py
```

CI runs this twice. The script checks both SHA-256 pins and recomputes prompt
work, token parity, acceptance, rates, speedup and interval from the sparse
rows. Exit zero means the evidence checks passed, **not** that NeuralSplice
passed.

`--variant=both|dflash2|lease` switches the fixed-budget ablation. `both` is the
default. `dflash2` or `lease` compares that arm alone with stock, on the same
prompts, 256-token lease and 32-token generation budget:

```bash
./teardowns/sparse-kv-dflash2/run.py --variant=dflash2
./teardowns/sparse-kv-dflash2/run.py --variant=lease
```

The pinned lease-only rows are unpaired, so `lease` prints a ratio of arm means
with no interval or verdict. A new measurement is opt-in:

```bash
./teardowns/sparse-kv-dflash2/run.py --live "$(mktemp -d)"
./teardowns/sparse-kv-dflash2/run.py --live "$(mktemp -d)" --variant=lease
./teardowns/sparse-kv-dflash2/run.py --live "$(mktemp -d)" --original
```

Live mode needs x86-64 Linux, Git, curl, Make, CMake, a C/C++ toolchain,
OpenSSL development headers, Zig 0.17.1 on `PATH`, `/dev/shm`, and free loopback
ports 8080 and 18092. Use a dedicated, trusted scratch directory. The script
fetches pinned sources and about 3.2 GB of weights, builds CPU binaries with
`GGML_NATIVE=ON`, starts and stops the servers, and writes logs plus `sparse.json`,
`sparse-dflash2.json`, `sparse-lease.json` or `original.json` there. It will not
overwrite a measurement. With `--live`, `--variant=lease` runs its own ABBA against
stock, so its ratio is paired. `--original` selects the archived workload, not the
original runner or its compiler flags. It has no lease-only arm.
Fresh times and output parity can vary. No live run rewrites the pinned files.
