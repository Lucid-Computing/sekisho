# M1 results

The six checks of milestone M1 ([MILESTONES](../MILESTONES.md#m1-checks)). "Check N" here is M1 task N. SPEC § 2.3 names its own conditions A to C: check 2 tests A, check 3 tests B, check 5 tests C. All six checks pass. Check 5 and the full-size part of check 2 ran in the GPU session, under its own conditions (below).

## Conditions

Every number here was measured under these conditions unless a row says otherwise. Two parts ran elsewhere, on one H200 in the GPU session: check 5 (see [its section](#check-5-scoring)) and the full-size part of check 2, the filler changes on our own proofs (see [check 2](#check-2-the-proof-binds-every-token)).

| Item | Value |
|---|---|
| Date | 4 December 2026 |
| Machine | Apple M3 Max, 36 GB RAM, macOS 15.7.3 (Darwin 24.6.0) |
| Linux runs | Ubuntu 24.04 linux/arm64 in Docker (OrbStack) on the same machine |
| FlashProve | `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c` (0.16.0); example `SHA256SUMS` checks pass |
| Sekisho | working tree on commit `346898e` |
| Tokenizer | `unsloth/Llama-4-Maverick-17B-128E-Instruct` at `86c5ecb6f2fbddf604c60120125fb202e09f2556`; `tokenizer.json` 27,948,578 bytes, sha256 `172c9eb4beafc72601690da3ccfcede5c2e6806a8d5ec1fca33e22acea8023a4` (the digest FlashProve publishes); `tokenizers` 0.23.3 |
| SP1 | SDK 6.10.0 executor, `RAYON_NUM_THREADS=4` |
| Guest repo | [ethorhil/flashprove-sp1-ethereum](https://github.com/ethorhil/flashprove-sp1-ethereum) at `0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59` |

FlashProve's stored examples used:

| Example | T | r | e | V | Notes |
|---|---|---|---|---|---|
| `accepted-proof` | 64 | 60 | 64 | 512 | exact match; proof 4,145,300 bytes |
| `full-size` | 1024 | 23 | 1024 | 202048 | exact match, Maverick shape, synthetic weights; proof 18,779,540 bytes |
| `accepted-proof-clipped-gap` | 64 | 15 | 47 | 512 | the only stored proof with e < T, so the only one with real filler. Used only to test filler binding, run with its own clipped-gap policy. Sekisho does not use that policy |

## Summary

| Check | Result | Evidence |
|---|---|---|
| 1. Build `cp_verify`; accept the example | yes | Builds on macOS and Linux arm64 with the published build word. Both examples: exit 0, last line `YES` |
| 2. A changed filler token is refused | yes | Every filler change on `accepted-proof-clipped-gap`: exit 1, `NO: proof-refused`. At full size on our six proofs (M3 task 6, H200, 2026-12-04): a changed filler token and a changed filler padding are refused, `NO: proof-refused` |
| 3. The token file | yes | y must be 0 when e < T; `requestHash` pins e, so it need not commit to y |
| 4. Single tokens; draft template | yes, with FLAG | CLEAN, FLAG, digits, hex, end and filler are single tokens. SUSPICIOUS is not (4 tokens) |
| 5. Scoring on the integer model | yes, on the six demo rows | D1 CLEAN, D2 and D2-w1 to D2-w4 FLAG, each then `<\|eot\|>`; 6 of 6, no range condition failing. One H200, 2026-12-04 |
| 6. SP1 wrap in execute mode | yes | Small and full-size examples: YES, output identical to native `cp_verify`; tampered inputs refused |

## Done when

| Item | Status |
|---|---|
| Each check has a recorded yes or no, with machine, commit and date | Yes, all six |
| A full-size proof completes in SP1 execute mode and the guest's verdict matches native `cp_verify` | Yes. 280,086,365,287 cycles, verdict YES, output identical to native apart from timings and build word |
| The draft template meets the check 5 pass criterion | Yes, on the six demo rows (owner decision below). The template is frozen with the same hash |

## Check 1: native build

| Build | Result |
|---|---|
| macOS arm64, Apple clang 17.0.0 | yes. Our own script with `verifier/build.sh`'s flags, minus the ELF-only ones Apple's tools reject. 46 s. Build word `93afdaf592393a54ebd17b681d1c03295eb883f0161ff0e6ab872a3b39939595`, equal to the one in `examples/README.md`. Binary sha256 `72fd877a6db7453bb7af79b18261ac56893638deeb6d9049ec85e128ed330034`. Upstream `verifier/build.sh` itself fails on macOS (GNU `stat -c`) |
| Linux arm64, g++ 13.3.0 | yes. Unmodified `verifier/build.sh`, 43.6 s, same build word. Last line `THE VERIFIER IS BUILT: ...`. Binary sha256 `25c4a614308b0db37a3a606c5e17d1ca62d6b291947284c3d5b90a96fbc2a864` |

Native timings, default threads, one run each:

| Example | Build | Exit, last line | Wall | Peak RSS |
|---|---|---|---:|---:|
| `accepted-proof` | macOS | 0, `YES` | 1.62 s | 223 MiB |
| `accepted-proof` | Linux arm64 | 0, `YES` | 0.81 s | 153 MiB |
| `full-size` | macOS | 0, `YES` | 12.09 s | 3.77 GiB |
| `full-size` | Linux arm64 | 0, `YES` | 18.67 s | 3.29 GiB |

The Linux binary gave the same exit code and last line as the macOS binary on all 38 cases below.

## Check 2: the proof binds every token

Each case changes one value and runs `cp_verify`. Every case exits 1.

| Change | Example | Last line |
|---|---|---|
| Filler token at 48 (0 to 1), 55 (0 to 511), 63 (0 to 1), 63 (0 to 48) | clipped-gap | `NO: proof-refused` |
| Filler token at 50 set to V (512) | clipped-gap | `NO: token-range` |
| Prompt token at 1, and at r (last prompt token) | all three | `NO: proof-refused` |
| Checked token (62, 31, 523) | all three | `NO: proof-refused` |
| r to r-1 or r+1 | all three | `NO: proof-refused` |
| e to T-1 with the original y | exact-match examples | `NO: statement-range` |
| e to T-1 with y = 0 | exact-match examples | `NO: proof-refused` |
| e to e-1, e+1, or T (y = 0) | clipped-gap | `NO: proof-refused` |

Both stored exact-match examples have e = T, so they hold no filler. The full-size filler check ran on our own six proofs in M3 task 6 (one H200, 2026-12-04, conditions as in check 5): a changed filler token right after the end token, and one at the last position T - 1, were both refused with `NO: proof-refused` on every proof (`verify/verify.tsv` in the collected tar). The binding comes from the request tree hash, which holds all T tokens, r and e whatever the policy (FlashProve `cp_verify.cpp` lines 2311 to 2318; FORMAT.md § 12.3).

## Check 3: the token file

| Case | Example | Last line |
|---|---|---|
| y = 1 or y = 511 with e < T | clipped-gap | `NO: statement-range` |
| y changed with e = T (199 to 200; 52599 to 52600) | exact-match examples | `NO: reply-differs` |
| y = V | | `NO: token-range` |
| Empty token file | | `NO: statement-required` |
| Eight-byte token file | | `NO: statement-range` |

All exit 1. How y enters: the statement holds a tree hash of the T + 2 request words, and y is not in it (FORMAT.md R15.7). The prover sends its y in round `REPLY`, and the verifier compares it with the caller's y. Before any proof check, `cp_verify` refuses e < T with y not 0 (`cp_verify.cpp` line 324; FORMAT.md § 12.2 rule 4). So with Sekisho's layout y is 0, `requestHash` pins e < T, and `requestHash` need not commit to y. The guest writes the zero file itself.

## Check 4: tokenizer and draft template

The ids are in [`fixtures/template/template.json`](../../fixtures/template/template.json) under `checks`.

| Check | Result | Ids |
|---|---|---|
| CLEAN, first reply token after the assistant header | yes | 199905 |
| SUSPICIOUS | no: 4 tokens in every context tried | 63, 2564, 116728, 79884 |
| FLAG, used for `Verdict.Suspicious` | yes | 72986 |
| Digits 0 to 9 | yes | 28 to 37 |
| Hex a to f, no leading space | yes | 77 to 82 |
| End token `<\|eot\|>` | yes | 200008 |
| Filler | token 0 | 0 |
| Token names ` WETH`, ` USDC` | 2 tokens each | 484, 14936 / 2792, 12781 |

The draft template is written (layout in [SPEC § 2.3](../SPEC.md#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain), template hash `0xd258a22fcba381d0d0f1df11368739e0e31e73447e95e5232f9839d236464d99`). Check 5 passed on it, and it froze with that hash.

## Check 5: scoring

Passed. FlashProve's integer model scored the six demo rows with the draft template, without proofs, and met the [pass criterion](../../fixtures/score-set/README.md#pass-criterion-for-m1-check-5) at pass mark 0.9. The template is now frozen, with the same hash.

| Item | Value |
|---|---|
| Date | 4 December 2026 (UTC) |
| Machine | Hugging Face Jobs, flavor `h200x2`, one NVIDIA H200 (143,771 MiB, driver 595.112.13), Intel Xeon Platinum 8488C, Ubuntu 24.04.4 |
| FlashProve | `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`; integer-model 0.16.0, torch 2.13.0, vllm 0.29.0 |
| Sekisho | The working tree on top of `346898e`, with all M3 code still uncommitted; the job ran a staged copy of `scripts/gpu`, `pipeline/sekisho/score_set.py` and `fixtures/score-set` (`STAGE-INFO`, staged 2026-12-04T14:46:17Z) |
| Rows | D1, D2, D2-w1 to D2-w4 only. Owner decision of 2026-12-04: the 100 synthetic rows were not staged, because the class split is not the point of the demo |
| Load, then scoring | model load 1,215 s; about 10.2 to 10.4 s a row |

| Row | Expected | Token at P | Token at P+1 | Correct |
|---|---|---|---|---|
| D1 | CLEAN | CLEAN (199905) | `<\|eot\|>` (200008) | yes |
| D2, D2-w1 to D2-w4 | FLAG (`Verdict.Suspicious`) | FLAG (72986) | `<\|eot\|>` (200008) | yes, 5 of 5 |

6 of 6 correct, no range condition failing. Class clean 1 of 1, class drain 5 of 5. With only six rows, the per-class floor says little about how well the model separates the classes; it only shows that both verdicts come out where the demo needs them. Source: `scores/scores.tsv`, `evaluate.log` and `m1-check5.pass` in the collected tar `sekisho-gpu-20261204T172414Z.tar` (bucket `0xchqrles/sekisho-m3`, folder `run-20261204T144630Z`).

## Check 6: SP1 wrap in execute mode

S1 steps 1 to 4 ([S1](S1-onchain-verifier-route.md)). Details and the patch review are in [`wrapper/guest-notes`](../../wrapper/guest-notes/README.md).

| Step | Result |
|---|---|
| 1. ethorhil's read-only mainnet check | yes. `verify/eth_call.py` against `ethereum-rpc.publicnode.com` at block 26553363: genuine proofs W1 and W0 accepted, all 3 mutations of each reverted. No key, no transaction |
| 2. Guest from pinned sources | yes. Built in linux/amd64 (Docker, Rosetta), the ELF is byte-identical to ethorhil's `elf/cpv.elf` (sha256 `b61e2472...d30a`), SP1 key `0x0032ad7a...9093` as pinned in their aggregation guest. 89-line patch reviewed: it cannot turn a NO into a YES. A macOS arm64 build is not byte-identical |
| 3. Small example in execute mode | yes. Verdict YES, output identical to native |
| 3. Tampered small example | yes. 5 of 5 refused natively (exit 1, `NO: proof-refused`) and by the guest (request stage exit 1, no journal) |
| 4. Full-size example in execute mode | yes. Verdict YES, output identical to native apart from timings and build word |

Small example (`accepted-proof`, T = 64), macOS-built ELF, machine otherwise idle:

| Run | Cycles | Wall | Peak RSS |
|---|---:|---:|---:|
| key | 6,495,856,798 | 48.1 s | 7.3 GiB |
| leaf | 6,207,980,042 | 46.2 s | 7.5 GiB |
| request | 15,172,627,482 | 102.0 s | 7.4 GiB |
| parent | 548,167,934 | 8.2 s | 1.2 GiB |
| total | 28,424,632,256 | 204.5 s | |

Full-size example (`full-size`, T = 1024):

| Run | Cycles | Wall | Peak RSS |
|---|---:|---:|---:|
| key | 21,649,998,552 | 210.3 s | 6.7 GiB |
| leaf | 18,448,468,105 | 187.7 s | 8.4 GiB |
| request | 237,636,182,481 | 1,781.3 s | 13.8 GiB |
| parent | 2,351,716,149 | 21.3 s | 4.6 GiB |
| total | 280,086,365,287 | 36 min 42 s | |

Other SP1 runs overlapped part of the full-size run, so its wall times are upper bounds. Cycle counts match ethorhil's reports (21.6, 18.4, 237.6, 2.4 and 280 billion). Peak memory is higher than their "about 10 GB". No tampered full-size run was made in SP1.

## Open

- Check 5 covered only the six demo rows. The 106-row set (`SEKISHO_STAGE_ALL=1`) has not been scored.
