# The commitment to Maverick's weights

How Sekisho's `modelId` is made, and how anyone can make it again. Milestone M3, task 5. The scripts that run it are in [scripts/gpu](../scripts/gpu/README.md).

Status: **reproduced on 2026-12-04.** One Hugging Face Job on one H200 ([MILESTONES](MILESTONES.md) M3) gave the published `KL.bin` and the published commitment ID: see [Our run](#our-run). Every reference below is to FlashProve at `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`.

## In short

We do not invent a procedure. We run FlashProve's own route for these weights, `examples/maverick/run.sh`. It commits with `-public-weights` and a 32-byte seed file that FlashProve publishes (`examples/maverick/public-seed.bin`). With the same public inputs, `cp_commit` then gives the same commitment ID every time. A correct run gives the ID that FlashProve publishes in `examples/maverick/expected.txt`, line 5:

```
c7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46
```

That value becomes `modelId` in `SekishoConfig`. Weight hiding is lost, and Sekisho does not need it: the weights are public.

## The inputs

| Input | Pinned by | Source |
|---|---|---|
| FlashProve source | commit `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`; sha256 of `git archive --format=tar HEAD` = `b4af4c3070fece9b5264fd02cae3a9a1c27f215c052c783bc949ce7dbab56c48` | inference-proofs `systems/flashprove/inputs.lock` |
| Weights | `unsloth/Llama-4-Maverick-17B-128E-Instruct-GGUF`, revision `41032e5471dd6ea5b349062d978626215d6c5bba`, folder `UD-Q4_K_XL`, five files, 232,134,674,688 bytes | `examples/maverick/run.sh` lines 74-79 |
| Weight digests | `6e2b8493…562a`, `d8e9f010…f8ca`, `2f74972e…30df`, `5dbe3bdc…1aa0`, `a7dc3e15…cb72` (full values in `examples/maverick/weights.sha256` and `scripts/gpu/lib.sh`) | `examples/maverick/weights.sha256`; the same in inference-proofs `workloads/fp-maverick-w1024-b1.yaml` |
| Calibration inputs | WikiText-2 raw train parquet `e83889ba…c9f7`; Llama 2 `tokenizer.json` `bcd04f0e…0f2e`; Llama 4 `tokenizer.json` `172c9eb4…23a4` | `scales/make_calibration_set.py` INPUTS. Meta's two repositories are gated. inference-proofs pins ungated copies with the same sha256 |
| Calibration set | `calibration_set.npy`, sha256 `a2ce04bd55b1b6fa2b9148744e087f5a2a484c1b3d525ea9fb2fc1ab8c6c2c02` | `scales/make_calibration_set.py` SET_SHA256 |
| Base configuration | `prover/examples/target_full_f2/{policy.txt,layout.txt}`, inside the pinned source | `run.sh` line 87 |
| Seed file | `examples/maverick/public-seed.bin`, 32 bytes `00 01 … 1f`, sha256 `630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd` | `run.sh` line 107; README.md lines 50-59 |
| Python for the fit | Python 3.13, torch 2.9.1+cu128, numpy 2.3.5, gguf 0.19.0, from the hash-locked `requirements.txt` | `run.sh` line 95 |
| Compiler | nvcc 13.2.86 (CUDA 13.2 Update 2), gcc and g++ 13 | `prover/docs/build.md` "What you need" |

## The procedure

On one H100 80 GB with 330 GB of available host memory and 245 GB of local disk (`examples/maverick/README.md` "You need"):

1. **Build** at the pin: `verifier/build.sh`, `prover/build.sh`, `weight_sums/build.sh` (`run.sh` line 90).
2. **Fetch and check the weights**: `run.sh download`, then `run.sh checksums` against `weights.sha256`.
3. **Declare them public**: one file `NAME.gguf.weights-are-public` per weight file, holding its sha256 (README.md "Run it", second line). `cp_commit` refuses `-public-weights` on a model file without one (`docs/operators-duties.md` "Declaring a model file's weights public").
4. **Make the calibration set** with `scales/make_calibration_set.py` from the three inputs. It needs no GPU, and it checks its own output digest.
5. **Fit**: `run.sh fit`. It runs `bin/weight_sums --eres 10`, `scales/calibrate.py --device cuda --eres 10` and `scales/words_to_policy.py` (`run.sh` lines 1471-1497). It stops unless `wsums.txt` and `KL.bin` match `expected.txt`.
6. **Commit**: `run.sh commit`, which calls (`run.sh` lines 1569-1570):
   ```
   cp_commit -weights WEIGHTS -config fit.N/config -M 1 -ivk commitment.N/ivk -isk commitment.N/isk \
     -public-weights examples/maverick/public-seed.bin
   ```
   It succeeds with exit 0 and a last line that says `is complete, and hides nothing` (`docs/operators-duties.md` lines 497-500). It prints one line `commitment ID: <64 hex>`.
7. **Compare**: `run.sh compare` checks five values against `expected.txt`: the digests of `wsums.txt`, `KL.bin`, `ivk/key.bin` and `ivk/leaf/0.bin`, and the commitment ID. It ends with `Your commitment is the published one.`

`scripts/gpu/10_fetch_inputs.sh`, `20_build.sh` and `30_fit_and_commit.sh` run these steps. They add one check after each step.

## Determinism: what "anyone can rebuild it" honestly means

Each step is reproducible to a different degree:

- **`wsums.txt`** comes from integer conversions on the CPU. `run.sh` says the program "is written to give the same file on every machine" (line 1478).
- **The calibration set** is a fixed function of its three input files, with the package versions that the script names (`make_calibration_set.py` docstring). We reproduced it byte for byte on an Apple M3 Max (macOS 15, Darwin 24.6), Python 3.13 with numpy 2.3.5, pyarrow 23.0.1 and tokenizers 0.22.2, on 2026-12-04, at FlashProve `9e2bdd8`. The script printed `the set is as expected`.
- **`KL.bin`, the scales,** come from "one float32 pass on the GPU, and its rounding can differ between GPU models, drivers and torch's CUDA libraries" (`run.sh` lines 1499-1504). FlashProve reports eight runs on H100 machines that gave the published values. It says this shows nothing for another GPU model, driver or library set (README.md lines 364-409). Our one run on an H200 also gave the published `KL.bin` ([Our run](#our-run)). That is one data point for one GPU, driver and library set, not evidence that every H200 matches. This is the weakest step.
- **`cp_commit`** has two modes:
  - Without `-public-weights` it draws a new random seed on every call. A second run on the same files gives another commitment ID and other files in `ivk/` (`examples/accepted-proof/README.md` line 75; `docs/operators-duties.md` lines 844-846). Such an ID can never be rebuilt. The inference-proofs adapter commits this way, to keep masking on.
  - With `-public-weights FILE` the seed comes from the file, and "`cp_commit` puts no other randomness into its files" (`docs/what-is-not-hidden.md` line 147). Same weights, same configuration files, same seed file and same `-M` give the same ID. A production build offers no other fixed seed: `-test-seed` exists only in test builds, and they reject a real model's files (`docs/glossary.md` "Test seed").

So "anyone can rebuild the commitment ID" means three things, from weakest to strongest requirement:

1. **No GPU.** Anyone can check that our `modelId` equals the ID that FlashProve publishes in `expected.txt`. They can also check that our `ivk/key.bin` and `ivk/leaf/0.bin` have the digests published there. This trusts FlashProve's published record.
2. **One H100, from our configuration files.** `policy.txt`, `KL.bin` and `layout.txt` are public: every verifier needs them, and Sekisho pins them by `configHash`. With them, the public weights, the published seed file and the pinned `cp_commit`, step 6 gives the same ID byte for byte. The GPU rounding of the fit plays no part.
3. **One H100, from nothing but public inputs.** Steps 1 to 7. This also re-derives `KL.bin`, which repeats on H100 machines as far as FlashProve reports, and may not repeat elsewhere.

Equal values show that making the commitment repeats. They do not show that the commitment is right (README.md lines 399-403).

### What `-public-weights` costs

FlashProve claims nothing hidden under this option: "not the weights, and not one client's request from another client in the same batch" (`docs/what-is-not-hidden.md` lines 143-151). Neither matters to Sekisho. The weights are public, and every request in a batch is our own. The option touches what is hidden. As we read it, it does not touch what a proof shows: `cp_verify` never takes the seed, and the prover holds the seed in either mode. This is our reading; FlashProve does not state it in these words. FlashProve also notes that no client can tell from the public files whether the option was used (same section). The published seed is what makes our claim checkable.

Proofs stay non-deterministic under the option, because each batch draws fresh random bytes (same section). Sekisho never uses proof bytes as an identifier (SPEC § 2.5).

## If the fit does not match

If `KL.bin` differs on the session's GPU, `run.sh fit` stops, and no later stage takes other scales (README.md lines 239-245). This is checkpoint C3 (`scripts/gpu/README.md`). It did not happen in our H200 run, but it can on another GPU, driver or library set. The owner decides in advance with `SEKISHO_FIT_DIFFERS`: `stop` ends the session there, with the fit's files saved; `own` commits to our own fit. Our own fit gives an ID that differs from the published one. Meaning 2 above still holds, from our published configuration files. Meanings 1 and 3 do not.

With `own`, `30_fit_and_commit.sh` does not patch `run.sh`. It repeats `run.sh`'s own calls outside its work directory: `cp_verify -plan accounting` on the fit's files, then step 6 with the same flags and the published seed, then upstream's example proof, checked against our ID. It records the digests of `KL.bin`, `policy.txt`, `layout.txt`, `wsums.txt`, `fold.txt`, `key.bin` and `leaf/0.bin`, and the ID, in `logs/commitment-source.txt`, marked "own fit, not FlashProve's published ID". The exact `cp_commit` call is in `commitment.N/command.txt`. `70_collect.sh` names that call, marked "own fit", as the command that made the ID, `ivk/` and the configuration files in `manifest-entries.json`. The table below then says so in its first rows.

## Our run

Steps 1 to 7 ran from public inputs alone (meaning 3 above), with `SEKISHO_FIT_DIFFERS=stop`. The fit gave the published `KL.bin`, and `run.sh compare` ended with `Your commitment is the published one.` So `modelId` is FlashProve's published ID, and meanings 1 to 3 all hold for it. On the H200 this is one run, not a series: see "Determinism" above.

From `host.txt`, `state.env`, `logs/run.sh-compare.log` and `SHA256SUMS` in the collected tar `sekisho-gpu-20261204T172414Z.tar` (private bucket `0xchqrles/sekisho-m3`, folder `run-20261204T144630Z`):

| Item | Value |
|---|---|
| Date (UTC) | 2026-12-04, job steps from 14:46:30 to 17:24:15 |
| Machine | Hugging Face Jobs, flavor `h200x2`, job `6b12d23ddccc34da944de8c2`. One NVIDIA H200 used (143,771 MiB, driver 595.112.13); Intel Xeon Platinum 8488C x 192; the host has 2,147 GB of memory, and the container had a 512 GB memory limit with 511 GB available (provision check in the job log); the flavor lists 512 GB; Ubuntu 24.04.4, Linux 6.12.115 |
| Software | nvcc 13.2.86, gcc 13.3.0; Python 3.13, torch 2.9.1+cu128, numpy 2.3.5, gguf 0.19.0 for the fit |
| FlashProve commit | `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c` |
| Sekisho commit | The working tree on top of `346898e`, with all M3 code still uncommitted; the job ran a staged copy of `scripts/gpu`, `pipeline/sekisho/score_set.py` and `fixtures/score-set` (`STAGE-INFO`, staged 2026-12-04T14:46:17Z) |
| Commitment ID | `c7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46` |
| Published or own | published: equal to `examples/maverick/expected.txt` |
| sha256 of `wsums.txt` | `689cd1d0e84e6c6059cd1c4056c8532a436d88f7fa3803d835d2964be33eb519` |
| sha256 of `KL.bin` | `df29bd823d62431945c3124138ed52e1f677db9224c4196505a91663ac48ab1a` |
| sha256 of `ivk/key.bin` | `178d8814def56f88fae45f273c7f70152dac887ddc9075b6aca2f895c24c7c38` |
| sha256 of `ivk/leaf/0.bin` | `e9dea311bb78bba70e6ec5db0196d5c4eba57498b0e8e4321d313025896c8dd0` |
| sha256 of `policy.txt` | `91803480b032dc993722b50d552703024f2e78a991c7a239852855177772ee0d` |
| sha256 of `layout.txt` | `a99b964bbd3648d6e3b4007fc9370b5c70c7e9668848daa039820bc9e03e8f80` |
| `configHash` | `0x11892b6a01455f55b89df1d5bf327d7560faca10530fbbb393b6841332f24224` (`pipeline/sekisho/claim.py` `config_hash` on the three collected files, SPEC § 2.4; computed on 2026-12-04 on the Apple M3 Max) |
| Times | download 5,293 s and `checksums` 193 s (232.1 GB from the Hub); building the three programs 1,194 s (1,289 s with the installs), alongside the download; fit 323 s (`run.sh`'s count; `state.env` says 324 s with the wrapper); `cp_commit` 1,763 s |

The five values that `compare` checks (`wsums.txt`, `KL.bin`, `key.bin`, `leaf/0.bin`, the ID) each equal `expected.txt`.
