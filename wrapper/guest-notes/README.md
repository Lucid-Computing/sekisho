# Guest notes: SP1 wrap reproduced up to execute mode

M1 check 6 ([S1](../../docs/spikes/S1-onchain-verifier-route.md) steps 1 to 4). No proof was made, no network prover was used, nothing was spent. This is the M1 record. Sekisho's own aggregation guest and host (M4) are described in [../README.md](../README.md).

Conditions for every number here: Apple M3 Max, 36 GB RAM, macOS 15 (Darwin 24.6), 4 December 2026. SP1 SDK 6.10.0 executor (`LightProver::execute`, `RAYON_NUM_THREADS=4`). FlashProve `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`. Guest repo [ethorhil/flashprove-sp1-ethereum](https://github.com/ethorhil/flashprove-sp1-ethereum) at `0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59`. Work files live outside the repo, in `sekisho-deps/sp1/`.

## What we used

We used ethorhil's guest: upstream C++ `cp_verify` plus an 89-line patch, compiled to RV64IM with xPack RISC-V GCC 15.2.0-1. Their pipeline runs the guest four times per call: the key, leaf and request stages, then a parent run that feeds the three stage journals to upstream's own combining code. An aggregation guest (Rust) checks the four proofs and commits an 804-byte statement.

The other wrap, [trustless-ai/flashprove-onchain-verifier](https://github.com/trustless-ai/flashprove-onchain-verifier) at `97357a3`, uses a Rust port of the verifier on the same SP1 6.10.0. We did not run it: S1 prefers the pinned C++ sources over a port.

## Results

| Step | Done | Result |
|---|---|---|
| 1. Read-only mainnet check | yes | `verify/eth_call.py` against `ethereum-rpc.publicnode.com`, block 26553363: W1 and W0 genuine proofs ACCEPTED, three mutations each REVERTED. No key, no transaction |
| 2. Guest from pinned sources | yes | Built in linux/amd64 (Docker, Rosetta), the ELF is byte-identical to their `elf/cpv.elf` (sha256 `b61e2472...`), SP1 key `0x0032ad7a...` as pinned in their aggregation guest. Built natively on macOS arm64, the ELF differs (see below) |
| 3. Small example, execute | yes | 28.425 B cycles, verdict YES, output identical to native `cp_verify` apart from timings and build word |
| 3. Tampered inputs | yes | 5 of 5 refused by native `cp_verify` and by the SP1 guest |
| 4. Full-size example, execute | yes | 280.086 B cycles, verdict YES, output identical to native `cp_verify` |

### Small example (`examples/accepted-proof`, T = 64), macOS-built ELF, machine otherwise idle

| Run | Cycles | Wall | Peak RSS |
|---|---:|---:|---:|
| key | 6,495,856,798 | 48.1 s | 7.3 GiB |
| leaf | 6,207,980,042 | 46.2 s | 7.5 GiB |
| request | 15,172,627,482 | 102.0 s | 7.4 GiB |
| parent | 548,167,934 | 8.2 s | 1.2 GiB |
| total | 28,424,632,256 | 204.5 s | |

The published ELF gives the same verdict and byte-identical stage and parent journals, with cycle counts within 500 of these.

### Full-size example (`examples/full-size`, Maverick shape, synthetic weights, T = 1024)

| Run | Cycles | Wall | Peak RSS |
|---|---:|---:|---:|
| key | 21,649,998,552 | 210.3 s | 6.7 GiB |
| leaf | 18,448,468,105 | 187.7 s | 8.4 GiB |
| request | 237,636,182,481 | 1,781.3 s | 13.8 GiB (macOS peak footprint 21.8 GB) |
| parent | 2,351,716,149 | 21.3 s | 4.6 GiB |
| total | 280,086,365,287 | 36 min 42 s | |

Other SP1 executions ran at the same time for part of this run, so wall times are upper bounds. Cycle counts match ethorhil's reports (21.6, 18.4, 237.6, 2.4 and 280 billion). Peak memory is higher than their "about 10 GB".

### Tampered small example

Each row flips the lowest bit of one byte. Native means upstream `cp_verify` built with g++ 13.3 in Ubuntu 24.04 arm64, and also a macOS clang build.

| Change | Native | SP1 guest |
|---|---|---|
| proof byte 2,072,650 (middle) | exit 1, `NO: proof-refused` | request stage exit 1, no journal |
| proof byte 44 | exit 1, `NO: proof-refused` | request stage exit 1, no journal |
| request token 0 (prompt) | exit 1, `NO: proof-refused` | request stage exit 1, no journal |
| request token 30 (prompt) | exit 1, `NO: proof-refused` | request stage exit 1, no journal |
| request token 62 (checked reply) | exit 1, `NO: proof-refused` | request stage exit 1, no journal |

A stage that refuses commits nothing, so no parent run and no statement can follow. Natively, upstream's 79-row tamper table (`every_kind_of_item.tsv`) is refused in full by both upstream `cp_verify` and the staged pipeline, with identical lines.

## The patch

All 89 lines sit behind `SP1_GUEST` or `CP_STAGE_HARNESS`; a normal build is unchanged.

1. `vf_common.h`, `parFor`: always takes the serial branch and compiles out the threaded one. The serial branch is upstream code and runs the same items in the same order. No verdict change.
2. `cp_verify.cpp`, stage mode: `cpStagesRun` runs only the selected stage in-process, with the same setup the forked child does (`innerThreads`, `calls_begin`, hash call count reset), and returns its status. No verdict change. One difference: the stage's captured output starts at process start, not at the fork. ethorhil checked that nothing prints before a stage on a passing path.
3. `cp_verify.cpp`, parent mode: instead of forking, it reads each stage's output and status from `journal/<stage>`. It requires the magic, the right mode, a pass status (3 or 12) and the same build word, else the stage counts as broken and the call ends NOT CHECKED. It does not check the journal's file hashes or arguments. In SP1 that binding is the aggregation guest's job. Run alone, a parent proof proves nothing; only the aggregation proof should be relied on.
4. `cp_verify.cpp`, `cpMain`: only `-stage-key`, `-stage-leaf`, `-stage-request`, `-stage-parent` are accepted. Everything else is refused.
5. `cp_verify.cpp`: `main` becomes `cp_verify_main`, called by the guest entry; `e23_verifier_build()` exposes the build word.

Our reading: the patch cannot turn a NO into a YES on its own. Every decision is upstream code. The soundness of the whole route also rests on the aggregation guest (about 140 lines) and the bare-metal runtime (about 450 lines), which we read but did not review line by line. Their own review is two AI reviewers, not a human audit.

## Findings for Sekisho

- The macOS arm64 build of the guest is not byte-identical: the darwin-hosted GCC emits slightly different code for three `std::stable_sort` helpers, and newlib carries different build paths. The SP1 key changes (`0x00f05ac4...`). Build the guest for proofs in linux/amd64.
- ethorhil's statement binds files by SHA-256. SPEC `requestHash` is keccak256 of the request file, and `configHash` is keccak256 of the config files. Our guest (S1 step 5) must take those bytes, check them against the journal's SHA-256, and hash them with keccak, or the stage guest must commit keccak itself.
- Both stored examples have e = T (no filler after the checked reply; W1 has y = 52599, not 0). So SPEC § 2.3 condition A (M1 check 2), a changed filler token after e, cannot be tested with stored proofs. Every prompt and reply token we changed was refused. FlashProve's docs say "A proof matches exactly one request file: all T tokens, r and e" and that the tools pad with token 0. A real test needs a new proof with e < T.
- A full-size execute needs about 14 GiB RSS on this Mac. That is close to the 16 GB Docker VM on this Mac, so we ran it natively.
