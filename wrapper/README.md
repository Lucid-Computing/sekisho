# wrapper

The SP1 wrap of the FlashProve check (SPEC § 2.6, S1 step 5, M4 tasks 1 and 2). It turns "the pinned FlashProve verifier accepted these files" into one 32-byte public value, the claim digest the gate computes.

Status: the guest and the host work in execute mode and on the Succinct prover network. The Sepolia D1 and D2 proofs were wrapped on 8 December 2026 ([S1-results](../docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)). The macOS guest builds serve the quick tests. The ELF whose key goes on chain is built reproducibly in linux/amd64. Built reproducibly in linux/amd64 by `wrapper/scripts/build-guest-reproducible.sh` (SP1's image `ghcr.io/succinctlabs/sp1:v6.10.0`, digest `sha256:9363a700...99f1`): production `sekisho-agg.elf` sha256 `83e8e923...021b`, program key `0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a`; TEST build sha256 `a66aa238...1c7e`, key `0x0001f39f580c9354932370692637ee115600ddaaf4ccf702914214635b04eff3`. Three clean builds gave the same bytes. The execute-mode selftest passes 23 of 23 with these two ELFs (Apple M3 Max, macOS 15.7.3, Docker under Rosetta, 4 December 2026). `Deploy.s.sol` pins both keys: outside Anvil it deploys `ZkVmVerifier` with the production key only.

## Layout

| Path | What |
|---|---|
| `core/` | Checks, claim digest and input formats. Shared by the guest and the host, tested natively |
| `guest/` | The aggregation guest (Rust, SP1). Commits `abi.encode(claimDigest)` and nothing else |
| `host/` | `sekisho-wrap`: builds stage inputs, runs stages and aggregation in execute mode, selftest, a gated `prove` |
| `scripts/` | `env.sh` (paths), `build-guest.sh`, `test.sh` (what `make wrapper` runs) |
| `guest-notes/` | The M1 record: ethorhil's wrap reproduced up to execute mode |
| `NOTICE`, `LICENSES/` | Attribution: code derived from ethorhil/flashprove-sp1-ethereum (Apache-2.0) |

## The route

```
FlashProve proof, request, config, ivk, ID
        │  host packs one input per stage (token file: four zero bytes, written by the host)
        ▼
cpv.elf (ethorhil's stage guest, unchanged)   run 4 times: key, leaf, request, then parent
        │  each run commits a journal: mode, status, build word, argv, every file's size and SHA-256, stdout
        ▼
sekisho-agg.elf (this folder)   verifies the 4 stage proofs, checks A1 to A12, commits claimDigest
        │  SP1 Groth16 wrap (Succinct prover network, circuit v6.1.0)
        ▼
ZkVmVerifier (pins the sekisho-agg program key)   ← SekishoGate.submitVerdict(id, v, proof)
```

`cpv.elf` is upstream `cp_verify` at FlashProve `9e2bdd8` plus ethorhil's reviewed 89-line patch, compiled to RV64IM. We reuse it unchanged: built in linux/amd64 it is byte-identical to theirs (sha256 `b61e2472...d30a`, M1 check 6). The host refuses any other stage ELF.

## Definitions

These are the exact encodings. `core/src/claim.rs` and `pipeline/sekisho/claim.py` implement them, and `pipeline/tests/test_claim.py` checks them against the gate.

| Name | Definition |
|---|---|
| `modelId` | The 32 bytes written by the 64 hex digits of the commitment ID, read left to right: the first two digits are byte 0. `cp_verify` prints the ID as eight 32-bit words, each `%08x`, so this is the order it prints. It reads capital hex letters as small ones; so do we. The guest compares the lower-case form |
| `configHash` | keccak256 over, for `policy.txt`, `KL.bin`, `layout.txt` in that order, the file's length as uint64 big-endian (8 bytes), then its bytes. In Solidity: `keccak256(abi.encodePacked(uint64(a.length), a, uint64(b.length), b, uint64(c.length), c))` |
| `requestHash` | keccak256 of the exact request file bytes (T words, r, e, each uint32 little-endian) |
| `claimDigest` | `keccak256(abi.encode(keccak256("sekisho.claim.v1"), modelId, configHash, requestHash, uint8 1))` |
| Public value | `abi.encode(claimDigest)`: the 32 bytes of the digest |

## The trust argument

**What the on-chain key pins.** `ZkVmVerifier` holds the program key of the production `sekisho-agg.elf`. A Groth16 proof that verifies under it shows that this exact program halted with exit code 0 and committed the 32 bytes the gate recomputes. Inside, the program pins the stage guest by its SP1 key (`FP_VK_DIGEST`, the key of `cpv.elf`) and by FlashProve's build word (`6a36af9e...c0d3`, a digest of the patched sources). So the chain is: on-chain key → `sekisho-agg.elf` → `cpv.elf` key → upstream `cp_verify` plus the patch.

**What `cpv.elf` checks (each stage run).** It runs one stage of upstream `cp_verify` on the files it is given, exactly as upstream's forked child would, and commits a journal: the mode, the stage's exit status, the build word, the argv, the size and SHA-256 of every input file, and the stage's output. The parent run reads the three stage journals and runs upstream's own combining code; its output ends with the verdict. Every verification decision is upstream code. A stage that refuses commits nothing. See [guest-notes](guest-notes/README.md) for the patch review.

**What `sekisho-agg.elf` checks.** Any failure panics: the run ends non-zero and commits nothing, and SP1 cannot prove it.

| # | Check | Why |
|---|---|---|
| A1 | Each of the four journals is the public values of a valid SP1 proof of `cpv.elf` (`verify_sp1_proof`) | The journals are real stage runs. **Proving only**: SP1's executor skips this call |
| A2 | Modes key 1, leaf 2, request 4, parent 5; stage status 3 or 12; parent status 0 | Every stage passed and the whole call exited 0 |
| A3 | All four carry the pinned build word | The pinned verifier sources ran |
| A4 | Same whole-call argv in all four, only the stage selector differs; and it is exactly `cfg ivk example.req example.y example.proof -id <ID> -j 1 -show-stages` | No `-policy`, `-bits` or other option; the parent combined one call |
| A5 | The three stages opened the same files; the parent those plus exactly the three stage journals (size and SHA-256) | The parent combined these runs, not others |
| A6 | Exactly the eight files the call opens; the leaf is the one `result-v1` names (`leaf=`) | No unopened decoy files (ethorhil's review, finding 1) |
| A7 | No line of any run begins `TEST BUILD:`. The parent's last line is exactly `YES`, and exactly one line begins `result-v1 `: the second-to-last. It has `status=0`, `claim=exact-match`, `policy=exact-match`, `sh=8`, `sT=4`, `F=24`, `bits=128` and `record=1`. Four lines from the end comes the `commitment:` line, ending with the clause `; the table has a record: ...`, and its count of rounds equals `commitment-assumed-rounds=` | Exact match only, as SPEC § 2.4 requires. `WITHIN LIMITS` (clipped gap) and every other ending are refused. The rest is FlashProve's acceptance rule ([`verifier/docs/output.md`](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/verifier/docs/output.md), "What a program must check", points 5 and 7), so a wrong Sekisho `policy.txt` (`record 0`, `F 23`) cannot pass on council review alone |
| A8 | The `modelId` input, the `-id` argument and `result-v1 id=` agree | The commitment ID in the claim is the one the stages compared with the key file |
| A9 | The request bytes have the size and SHA-256 the stages bound; their T, r and e equal `result-v1`'s `T=`, `r=`, `e=` | `requestHash` is computed over the bytes the verifier checked |
| A10 | e < T, the token file the stages bound is four zero bytes, and `result-v1` says `y=no` | SPEC § 2.3: with e < T, y must be 0; `requestHash` pins e, so the claim need not commit to y |
| A11 | `policy.txt`, `KL.bin`, `layout.txt` have the sizes and SHA-256 the stages bound | `configHash` is computed over the files the verifier read |
| A12 | Compute `requestHash`, `configHash`, `claimDigest` (policy 1) from those bytes; commit the digest | The only public value |

A2 to A6 follow ethorhil's aggregation guest (steps 2 to 6b). A7 to A12 are Sekisho's.

**What a verified proof does not show.** It shows that the pinned C++ `cp_verify` accepted these files. FlashProve's soundness theorem is about its Lean verifier; C++ and Lean agreement is tested upstream, not proved. The guarantee also rests on SP1 (zkVM, recursion, Groth16 setup), SHA-256 and keccak256, and FlashProve's own assumptions (its `docs/limits.md`). Proof of work counted by the configuration is accepted, as in every FlashProve example configuration (acceptance rule, point 6); weight hiding is not checked by any call. The commitment ID is only as good as its source: the gate takes it from `SekishoConfig`, set by the council ([COMMITMENT.md](../docs/COMMITMENT.md)). The glue (patch, bare-metal runtime, ethorhil's aggregation, this guest) was reviewed by AI reviewers, not audited.

**Rules that differ in the test guest.** FlashProve's stored exact-match examples have e = T, so the production guest refuses them (A10), and no stored proof has both exact match and e < T. Under the canonical call `cp_verify` refuses the clipped-gap example (`NO: policy`). So the tests use a second build, `sekisho-agg-TEST-allow-full-reply.elf` (cargo feature `allow-full-reply`), that also accepts e = T with `y=yes`. It is a different program with a different key, so `ZkVmVerifier` never accepts its proofs. Do not deploy its key. The production rule e < T is tested natively and in execute mode on synthetic calls (below), and end to end on the Sepolia D1 and D2 proofs, in execute mode and proved ([S1-results](../docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)).

## Commands

```sh
make wrapper                                   # everything below, then the execute-mode selftest
wrapper/scripts/build-guest.sh                 # build/sekisho-agg.elf and the TEST variant
wrapper/target/release/sekisho-wrap digest CASE                      # claim of a case, natively
wrapper/target/release/sekisho-wrap execute CASE RUN --cpv-elf ELF --agg-elf ELF [--cache DIR]
wrapper/target/release/sekisho-wrap selftest --flashprove DIR --cpv-elf ELF --agg-elf ELF \
    --agg-test-elf ELF --work DIR [--pipeline DIR] [--full-size]
```

A CASE directory holds `config/` (`policy.txt`, `KL.bin`, `layout.txt`), `ivk/` (`key.bin`, `leaf/<k>.bin`), the request (`request.req` or `example.req`), the proof (`proof` or `example.proof`) and the ID (`id.txt` or `ID.txt`). The host writes the token file itself (four zero bytes) and refuses e = T unless `--allow-full-reply` (tests only). `execute` prints each run's cycles, then `COMMITTED claimDigest 0x...` or `REFUSED: ...`. It also runs the same checks natively and stops if the guest and the native code disagree.

`prove` is wired to the Succinct prover network (stages compressed, aggregation Groth16) and refuses unless all of these hold: `--network`, `--owner-approved-spend`, `SEKISHO_ALLOW_PROVER_SPEND=yes`, and `NETWORK_PRIVATE_KEY` in the environment. Local CPU proving is refused. A unit test checks the refusals. For each stage and for the aggregation it writes `request.json` when it sends a request and `proof.bin`, `vk.json`, `receipt.json` when the proof comes back. At the end it writes `OUTDIR/wrapped.json` (program key, claim digest, public values, the Groth16 proof and `receipts_dir`, the local path of OUTDIR). The released `wrapped.json` files replace `receipts_dir` with `receipts`, the name of the receipts tar (`fixtures/manifest.json`).

Run again on the same OUTDIR, `prove` reuses a saved proof only if its receipt names the same ELF, mode, key and run note (program key, expected claim, aggregation ELF and flags), its public values match the receipt, and it verifies locally. It refuses a directory that has a request and no proof. Fresh or reused, every stage proof must commit exactly `RUN/<stage>.journal` before `prove` sends the parent and aggregation requests.

The network reserves gas limit x max price + base fee from the balance before it accepts a request. `--stage-gas-limit` is one value shared by the key, leaf, request and parent stages (there is no per-stage flag); `--agg-gas-limit` covers the aggregation. So the parent reserves the ceiling sized for the request stage, which used about 245 B PGU, while the parent used about 2.2 B (D1 and D2, [S1-results](../docs/spikes/S1-results.md#cost)). To keep the reservation low, let the run go until the request stage is proved, then run again on the same OUTDIR with a smaller `--stage-gas-limit`: saved stage proofs are reused whatever the limit. On 8 December 2026, D2's parent request with `--stage-gas-limit 300000000000` was refused (336.46 PROVE reserved, balance 284.83); a second run with `--stage-gas-limit 3000000000` reused the key, leaf and request proofs and finished ([S1-results](../docs/spikes/S1-results.md#cost)). Size each limit from the PGU measured in S1-results, or from `gas` in `RUN/<stage>.exec.json` (recorded by `execute`; null in some runs).

Two read-only commands use `NETWORK_PRIVATE_KEY` and spend nothing: `sekisho-wrap params` (the requester's balance and the current base fees and prices per PGU) and `sekisho-wrap request-info ID...` (cycles, gas limit, gas used in PGU, base fee, max price per PGU, and creation and fulfillment times of each request). `request-info` also prints the network's deduction and refund fields, but these came back empty for all ten D1 and D2 requests, so the cost of a wrap comes from the balance difference read with `params` ([S1-results](../docs/spikes/S1-results.md#cost)).

Before its first network request, `prove` also checks, locally: the aggregation ELF's program key (local setup) equals `--program-vkey`, the key the gate's `ZkVmVerifier` pins (a macOS or TEST build has another key); `RUN/<stage>.input` are exactly the inputs `--case` gives; and RUN's execute-mode journals (from `sekisho-wrap execute CASE RUN`) name the case's files, and the aggregation ELF commits the case's claim on them in execute mode. `--allow-full-reply` (e = T, the upstream examples, M4 task 3) therefore passes only with the TEST build, which accepts e = T. `request.json` records the flag, the program key and the expected claim. `--dry-run` runs these checks and stops, with no network and no approval:

```sh
wrapper/target/release/sekisho-wrap prove RUN OUT --dry-run --cpv-elf ELF --agg-elf ELF --case CASE \
  --program-vkey 0x... [--allow-full-reply]
```

Paths come from `scripts/env.sh`: `SEKISHO_FLASHPROVE` (FlashProve at `9e2bdd8`), `SEKISHO_CPV_ELF` (ethorhil's `elf/cpv.elf` at `0cdfcc3`), `PROTOC` (protoc 31.1, for the SP1 SDK build). Defaults point into `../sekisho-deps` next to the repository.

## Tests

`make wrapper` runs, in order: `cargo fmt --check`; `cargo test` (native unit tests of A2 to A12 on synthetic calls, the claim encodings, a fixed vector shared with `test_claim.py`, input packing, the `prove` refusals); the host and guest builds; then `sekisho-wrap selftest` in SP1 execute mode. Selftest results (23 of 23 pass without `--full-size`, run on 4 December 2026 after the A7 and `prove` changes; `--full-size` adds 3 rows, which passed in the earlier full-size run and were not rerun since; the new A7 was checked on the full-size journals with `sekisho-wrap agg`):

| Test | Guest | Result |
|---|---|---|
| Small example: key, leaf, request, parent runs of `cpv.elf` | stage | All pass, parent last line `YES`. Inputs and journals byte-identical to M1's run of ethorhil's published ELF |
| Small example, real journals | TEST | Commits `0x90b9ff7b...4daf`, equal to `claim.py` and the native Rust value |
| Small example, real journals | production | Refused: `e-not-below-t` (e = T = 64) |
| `prove --dry-run`: TEST ELF, its own key, `--allow-full-reply` | host | Every check before the network passes |
| `prove --dry-run`: production ELF with `--allow-full-reply`; a key other than the ELF's; e = T without the flag; a stage input that is not the case's | host | Refused before any request |
| One request token changed (token 30); the checked reply token changed (token 63) | TEST | Refused: `request` |
| One config byte changed (`KL.bin` byte 0; `policy.txt` last byte) | TEST | Refused: `config` |
| A wrong commitment ID (last byte) | TEST | Refused: `model-id` |
| One proof byte changed (byte 2,072,650) | stage | Request stage exits 1, `NO: proof-refused`, no journal |
| One request token changed (token 30) | stage | Request stage exits 1, `NO: proof-refused`, no journal |
| One config byte changed (`KL.bin` byte 0) | stage | Key stage exits 1, `NO: model-statement`, no journal |
| A wrong commitment ID | stage | Key stage exits 1, `NO: model-statement`, no journal |
| Another token file (y = 200, not 199; e = T) | stage | Request stage exits 1, `NO: reply-differs`, no journal |
| Full-size example (Maverick shape, synthetic weights, T = 1024), real journals | TEST | Commits `0x4c5dc57c...553c`, equal to `claim.py`; the production guest refuses it (e = T) |
| Synthetic e = 63 < T, y = 0, `y=no` | production | Commits `0xb62cff5b...6616`, equal to `claim.py` |
| Same, the stages bound y = 1 | production | Refused: `token-file` |
| Same, last line `WITHIN LIMITS: clipped-gap ...` | production | Refused: `verdict` |
| Same, `claim=clipped-gap` | production | Refused: `policy` |
| Same, the filler token at T-1 changed | production | Refused: `request` |

A tampered request never commits another digest: either a stage refuses it, or the aggregation finds bytes the stages did not check. A row passes only for the expected reason: in every aggregation row the guest and the same checks run natively agree and the guest's panic names the expected code, and every stage row requires the expected `NO:` line.

"Synthetic" rows use the real journals of the small example, rewritten so that the stages appear to have checked e = 63 and a zero token file. They test the production rules A7, A9 and A10 on the real guest. No stored FlashProve proof has both exact match and e < T. The Sepolia D1 and D2 proofs ran the full path for the production rule, in execute mode and proved, on 8 December 2026 ([S1-results](../docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)). No altered copy of a real Sepolia proof has been run through the guest: the tamper rows above use the small example and synthetic inputs.

What execute mode does not exercise: A1. SP1's executor treats `verify_sp1_proof` as a no-op (`sp1-core-executor` 6.10.0, `minimal/ecall.rs`), so the aggregation runs here on journals without checking any proof. ethorhil's own `agg-execute` needs real compressed stage proofs as input and also skips verification in execute mode ("Only proving tests deferred-proof verification", their `docs/REVIEW.md`, finding 6). We feed the journals that the stage runs committed in execute mode instead. The rewritten journals in the synthetic rows have no proof behind them at all; in proving, A1 would refuse them.

## Numbers

Conditions for every number here: Apple M3 Max, 36 GB RAM, macOS 15.7.3 (Darwin 24.6.0), 4 December 2026. SP1 SDK 6.10.0 executor (`LightProver::execute`), `RAYON_NUM_THREADS=4`. Sekisho working tree on commit `346898e` with uncommitted changes. FlashProve `9e2bdd8`. Stage guest `cpv.elf` sha256 `b61e2472...d30a`. Aggregation guests built on macOS with cargo-prove `sp1 (d83ed91)` and the `succinct` toolchain (rustc 1.96.0-dev): production `sekisho-agg.elf` sha256 `b9c62681b9b4f0cfafc62547f791f11373f66caefefca8552197a861d960a835` (program key `0x00eb4017...b6de`), TEST variant `a2119993de9d825053586b21d2099468b033697b3bd94fb51fe5cd109d80d045` (`0x00cb83a2...ada0`), 324,120 bytes each, built after the A7 change of 4 December 2026. The aggregation rows were measured with these builds; the full-size aggregation row by `sekisho-wrap agg` on the journals of the earlier full-size run. One run each. Wall times are the executor's own timings.

| Run | Cycles | Wall |
|---|---:|---:|
| Small: key, leaf, request, parent | 6,495,856,948; 6,207,980,180; 15,172,627,902; 548,167,934 | 46.4 s; 43.6 s; 96.7 s; 8.0 s |
| Small: aggregation, commits | 7,691,752 | 0.13 s |
| Small: aggregation, refusals | 4,151,783 to 4,382,292 | about 0.07 s |
| Full size: key, leaf, request, parent | 21,649,998,706; 18,448,468,251; 237,636,182,905; 2,351,716,149 | 153.2 s; 116.5 s; 1,513.2 s; 20.7 s |
| Full size: stages total | 280,086,366,011 | |
| Full size: aggregation, commits | 33,372,990 | 0.54 s |

For the small example, the stage cycle counts, our stage inputs and the four journals are identical to M1's run of the same published ELF. The full-size total is within 1,000 cycles of M1's, which used a macOS-built stage ELF ([M1-results](../docs/spikes/M1-results.md)). The aggregation adds about 0.03% to the small call and 0.01% to the full-size call. Most of its full-size cycles hash `layout.txt` (224,975 bytes) twice, with SHA-256 and keccak256, in software.

Peak resident memory of the whole selftest process: 9.56 GiB for the small example and its tampered runs, 13.40 GiB with the full-size example (`/usr/bin/time -l`). `scripts/test.sh --full-size` took 1,821.7 s with the small example's stage runs already cached.
