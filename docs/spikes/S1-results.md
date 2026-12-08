# S1 results

What the proof route ([S1](S1-onchain-verifier-route.md)) has shown so far, and what it has not. Steps 1 to 4 are in [M1-results](M1-results.md). This page covers step 5 (our guest) and step 6 (on chain), except the small upstream example end to end (M4 task 3). The two FlashProve proofs of the public demo, D1 and D2 on the Sepolia domain, were wrapped on 8 December 2026 and pass `submitVerdict` in a forge test on the Sepolia domain ([Real wraps](#real-wraps-sepolia-d1-and-d2)).

## Summary

| Part | State | Evidence |
|---|---|---|
| Stage guest `cpv.elf` | ethorhil's build, reused unchanged | M1 check 6: built in linux/amd64 it is byte-identical to theirs |
| Aggregation guest `sekisho-agg.elf` | Works in SP1 execute mode. Commits the gate's claim digest; refuses every tampered input tested. Proved on the Succinct prover network for D1 and D2 | Below; [wrapper/README.md](../../wrapper/README.md) |
| Host `sekisho-wrap` | Builds inputs, runs everything in execute mode, and proves on the Succinct prover network | `wrapper/host`; [Real wraps](#real-wraps-sepolia-d1-and-d2) |
| `ZkVmVerifier` with SP1's Groth16 verifier | Accepts a real SP1 Groth16 proof inside `submitVerdict` on Anvil; refuses every mismatch tested | Below |
| Wrap of a real FlashProve proof | Done for D1 and D2 (Sepolia domain). Each is a 356-byte Groth16 proof under the production key; `submitVerdict` accepts it in a forge test on the Sepolia domain and refuses every mismatch tested | [Real wraps](#real-wraps-sepolia-d1-and-d2) |
| Production program key | `0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a` | linux/amd64 reproducible build, ELF sha256 `83e8e923...021b`; three clean builds identical; selftest 23 of 23 with it (4 December 2026) |

## Conditions

Every number on this page was measured under these conditions unless a section or row says otherwise. [Real wraps](#real-wraps-sepolia-d1-and-d2) and [Cost](#cost) give their own conditions.

| Item | Value |
|---|---|
| Date | 4 December 2026 |
| Machine | Apple M3 Max, 36 GB RAM, macOS 15.7.3 (Darwin 24.6.0) |
| Sekisho | working tree on commit `346898e` with uncommitted changes |
| FlashProve | `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c` |
| SP1 | SDK 6.10.0. Execute mode: `LightProver::execute`, `RAYON_NUM_THREADS=4`. Proving (the step 6 test-guest proof): local CPU prover, Groth16 with native gnark, circuit v6.1.0 |
| Stage guest | `cpv.elf` sha256 `b61e2472...d30a` (ethorhil at `0cdfcc3d7ec8b16092b84fe3d5ace9816f75cc59`) |
| Aggregation guest | built on macOS, tests only: production `b9c62681b9b4f0cfafc62547f791f11373f66caefefca8552197a861d960a835`, TEST `a2119993de9d825053586b21d2099468b033697b3bd94fb51fe5cd109d80d045` (rebuilt after the A7 change of 4 December 2026; the aggregation rows below are from these builds) |
| Chain | Anvil and forge 1.8.6, solc 0.8.28, 200 optimizer runs; SP1 verifier from `succinctlabs/sp1-contracts` v6.1.1, `src/v6.1.0/SP1VerifierGroth16.sol` |

Each number is from one run.

## Step 5: the aggregation guest in execute mode

The guest's checks A1 to A12 are listed in [SPEC § 2.6](../SPEC.md#26-iinferenceverifier-and-the-proof-route) and [wrapper/README.md](../../wrapper/README.md#the-trust-argument).

| Case | Guest | Result |
|---|---|---|
| Small example (T = 64), real journals | TEST | Commits `0x90b9ff7bc3f01f82f89961f15b0233db4fffb369dfa818c28279373f3e204daf`, equal to `claim.py` and the native Rust value |
| Small example | production | Refused: `e-not-below-t` (e = T) |
| Request token changed (token 30, and the checked token 63); `KL.bin` or `policy.txt` byte changed; wrong ID | TEST, genuine journals | Refused: `request`, `config`, `model-id` |
| Proof byte changed; request token changed | stage | Request stage exits 1, `NO: proof-refused`, no journal |
| `KL.bin` byte changed; wrong ID | stage | Key stage exits 1, `NO: model-statement`, no journal |
| Token file y = 200 (e = T) | stage | Request stage exits 1, `NO: reply-differs`, no journal |
| Synthetic e = 63 < T, y = 0 | production | Commits `0xb62cff5b...6616`, equal to `claim.py` |
| Synthetic, with y = 1, a `WITHIN LIMITS` last line, `claim=clipped-gap`, or a changed filler token | production | Refused |
| Full size (Maverick shape, synthetic weights, T = 1024) | TEST | Commits `0x4c5dc57c7f7d6294490e436e220e280053d51580087f5a7ac2b9152101ab553c`, equal to `claim.py` |
| Full size | production | Refused (e = T) |

A tampered request never commits another digest: either a stage refuses it, or the aggregation refuses bytes the stages did not check. `claim.py` equals the gate's `claimDigestOf` on a simulated deployment, for two config hashes and both verdicts (`pipeline/tests/test_claim.py`).

The pipeline drives the real host too: `SEKISHO_WRAPPER_EXECUTE=1 uv run pytest tests/test_prove_wrap.py -k real` runs `sekisho-wrap execute` on the small example through `wrap.py` and passes (225.9 s).

| Run | Cycles | Wall |
|---|---:|---:|
| Small: key, leaf, request, parent stages | 6,495,856,948; 6,207,980,180; 15,172,627,902; 548,167,934 | 46.4 s; 43.6 s; 96.7 s; 8.0 s |
| Small: aggregation, commits | 7,691,752 | 0.13 s |
| Small: aggregation, refusals | 4.2 million to 4.4 million | about 0.07 s |
| Full size: key, leaf, request, parent stages | 21,649,998,706; 18,448,468,251; 237,636,182,905; 2,351,716,149 | 153.2 s; 116.5 s; 1,513.2 s; 20.7 s |
| Full size: stages total | 280,086,366,011 | |
| Full size: aggregation, commits | 33,372,990 | 0.54 s |

The aggregation adds about 0.03% to the small call and 0.01% to the full-size call. Peak resident memory of the whole selftest process: 9.56 GiB for the small runs, 13.40 GiB with the full size. For the small example, our inputs and all four journals are byte-identical to M1's run of ethorhil's published ELF.

**Not exercised in execute mode: A1.** SP1's executor treats `verify_sp1_proof` as a no-op (`sp1-core-executor` 6.10.0, `minimal/ecall.rs`). So these runs check the aggregation's logic on the journals the stages committed, not that each journal has a proof. A1 runs only when proving.

**The e < T rule.** Every stored exact-match example has e = T, and the production guest requires e < T. So the commits above come from a TEST build (cargo feature `allow-full-reply`) with a different program key, or from synthetic journals. The production rule ran on synthetic calls here, and on real proofs with D1 and D2 on the Sepolia domain ([Real wraps](#real-wraps-sepolia-d1-and-d2)). The M3 devnet proofs are not wrapped and will not be: they bind chain 31337 and the devnet gate.

## Step 6, on-chain half: a real Groth16 proof through the gate

The proof comes from a tiny test guest that reads a bytes32 and commits it, and checks nothing else. It is not a FlashProve proof and it does not show that any model said CLEAN. It tests the on-chain half of the route: SP1's real Groth16 verifier, `ZkVmVerifier`, and the gate. The guest and host are outside the repository (local only); the proof record is `contracts/test/verifier/fixtures/groth16-d1.json`.

The committed value is the gate's `claimDigestOf(1, Clean)` for scenario D1 on the `scripts/devnet.sh` deployment, with the template `0xd258a22f...` (frozen after M1 check 5 passed, hash unchanged) and Anvil's placeholder model ID and config hash.

| Item | Value |
|---|---|
| Test guest ELF sha256 | `d0aa473512923c64e8666d93c6cdc62861dfd49fabc82c0a5b22879e1452ccac` |
| Program key | `0x004f2b2ffa8457b6a561db7e86d80b17c4ba2c5cc21553e373bf1eedd0b70310` |
| Proof | 356 bytes, selector `0x4388a21c` (equals `VERIFIER_HASH` of the v6.1.0 verifier) |
| Setup | 10.1 s |
| Groth16 proof | 224.1 s |
| Total wall | 236.6 s |
| Peak RSS | 13,763,035,136 bytes (12.8 GiB); macOS peak memory footprint 27,332,160,192 bytes |
| Downloads | Groth16 circuit artifacts v6.1.0, 6,211,807,514 bytes (sha256 `18beebb6...7810`), 7.9 GB extracted |

**Gas.**

| Where | Gas |
|---|---:|
| `submitVerdict` D1 CLEAN, fast-path release, full transaction on Anvil | 466,117 |
| Same call inside the forge test (`gasleft` around the call; the test asserts under 500,000) | 466,904 |
| For comparison: the same call with `MockVerifier` on Anvil | 243,098 |

So the Groth16 check and its calldata add about 223,000 gas. The real aggregation guest's proof goes through the same verifier with the same 32-byte public value. Its in-test gas for D1 and D2 is in [Real wraps](#real-wraps-sepolia-d1-and-d2) (a forge test measure, not a transaction receipt like the 466,117 above).

**Refusals, all with the real verifier and proof** (`contracts/test/verifier/ZkVmVerifierGroth16.t.sol`, and on Anvil): a wrong program key; 23 flipped proof bytes (the selector and two bytes in each of the 11 words); the proof for another withdrawal; the other verdict; a replay; a verdict after GRACE. A flipped byte that puts a point off the curve makes the BN254 precompile use all the gas it is given. `ZkVmVerifier` still returns false, but such a refusal costs most of the transaction's gas limit (SPEC § 2.6).

**On Anvil.** `scripts/devnet.sh` with `VERIFIER=zkvm` and the test program key deployed the gate at its fixture address `0x0165878A...Eb8F`, with route `sp1-groth16` and SP1 verifier version v6.1.0. A flipped byte reverted with `ProofRejected`. The genuine proof was accepted (status 1, 466,117 gas), the withdrawal became Released and the recipient got 1.5 mWETH. A replay reverted with `WrongStatus`.

**This fixture breaks on purpose** when the template hash changes or when Anvil gets a real model ID or config hash: the committed digest no longer equals `claimDigestOf(1, Clean)`, and the acceptance tests fail. Regenerating it takes one local CPU proof (about 4 minutes and 13 GiB on this machine).

## Real wraps (Sepolia D1 and D2)

Conditions for this section and [Cost](#cost): Sekisho is the working tree on commit `14c929d` plus the commit that adds this section (the prove host's reuse and resume changes and the Sepolia gate test). Other conditions as in the [table above](#conditions), except the date, the aggregation guest (the production linux/amd64 build, sha256 `83e8e923...021b`) and proving, which ran on the Succinct prover network.

The proofs come from the second GPU session on the Sepolia fixtures: Hugging Face job `6b16cca9c52f69592717b0c0`, flavor `h200x2` (two H200, listed at $10.00 per hour by `hf jobs hardware`, read 4 December 2026), timeout 6 h, cap $60, approved by the owner on 7 December 2026. Its steps ran from 15:11:43Z to 16:32:44Z on 7 December 2026 (`steps.tsv`). `hf jobs inspect` (read 8 December 2026) gives 4,868 s of running time; at the listed price that is about $13.5 (computed, not a bill). It proved the six Sepolia requests (D1, D2, D2-w1 to D2-w4) under the same commitment ID as M3 (`c7982f8a...1f46`) and config hash `0x11892b6a...4224`. M1 check 5 passed on the Sepolia set (the job's `scores/m1-check5.pass` and `evaluate.log`). Native `cp_verify` on the GPU accepted every proof and refused every altered copy (the job's `public/verify.tsv`: 6 cases, 7 checks each, all pass). Files and sha256: release `m4-sepolia-2026-12-08` in [fixtures/manifest.json](../../fixtures/manifest.json), prepared locally and not published yet.

**Execute mode first** (Apple M3 Max, 36 GB, macOS 15.7.3, 8 December 2026, production `sekisho-agg.elf` sha256 `83e8e923...021b`). For both proofs the four stages pass, the parent ends `YES`, and the guest commits the gate's claim digest: D1 `0x45db578e...836e` (withdrawal 1, CLEAN), D2 `0x9962e4a6...08c9` (withdrawal 5, SUSPICIOUS). Before this, the production guest, with its e < T rule, had run only on synthetic calls. Each call is about 280.0 billion cycles, like FlashProve's full-size example. `prove --dry-run` passes with the production key.

**Proving** on the Succinct prover network (mainnet auction), 8 December 2026, requester `0x6706fE19D442eec5D68FbbdD302F01CBe2F44503`, approved by the owner on 8 December 2026. Stages compressed, aggregation Groth16 (circuit v6.1.0). Cycles, PGU and times come from `sekisho-wrap request-info`. Times are from request creation to fulfillment; PGU is the network's `gas_used`.

| Request | Cycles | PGU | D1 time | D2 time |
|---|---:|---:|---:|---:|
| key | 21.65 B | 19.47 B | 7.5 min | 5.0 min |
| leaf | 18.45 B | 16.26 B | 7.9 min | 6.1 min |
| request | 237.55 B (D1), 237.56 B (D2) | 244.80 B (D1), 244.72 B (D2) | 87.4 min | 60.4 min |
| parent | 2.35 B | 2.23 B | 1.5 min | 0.8 min |
| aggregation + Groth16 | 33.4 M | 33.4 M | 0.8 min | 0.6 min |

Each wrapped proof is 356 bytes, selector `0x4388a21c` (SP1 v6.1.0 Groth16), under the production program key `0x0018dc82...fd3a`. Before the parent and aggregation requests, the host checks that every stage proof, fresh or reused, commits exactly the journal the execute run saved for that stage.

**On chain.** `contracts/test/verifier/RealWrapSepolia.t.sol` deploys the whole stack fresh, as the demo will (CREATE3 path, chain id 11155111, FlashProve's Maverick commitment ID, the M3 config hash, the production key, and SP1's v6.1.0 Groth16 verifier built by the test), and replays the Sepolia scenarios. It uses no contract already on Sepolia. So a `--fork-url` run on Sepolia adds nothing over a local run, and it gives the same result only while the CREATE3 addresses are still empty there. All 15 tests pass, locally and with `--fork-url` on Sepolia (forge 1.8.6, Apple M3 Max, 8 December 2026, working tree on `14c929d` plus this change). The test needs the release files in `fixtures/wrapped/` (git-ignored) and skips without them, so it is left out of `.gas-snapshot`.

The gas figures below are `gasleft()` deltas around `submitVerdict` inside the forge test, not full transactions: a transaction adds the base cost and calldata.

- D1: `submitVerdict(1, CLEAN, proof)` releases the withdrawal on the fast path, 469,466 gas.
- D2: `submitVerdict(5, SUSPICIOUS, proof)` locks it, 314,038 gas.
- Refused with `ProofRejected`: the other verdict (both proofs), another withdrawal of the same gate, D1's proof on D2's gate (another gate address and other features), another chain id, another model ID, another config hash, three flipped proof bytes. Refused by the SP1 verifier: the TEST build's key and the tiny test guest's key. Refused by status (`WrongStatus`): a replay. Refused by time (`GraceExpired`): a verdict after GRACE.
- Not tested with the real proofs: the template or codec, the config epoch, and the policy (fixed at exact match). Their controls use the test stubs.

**Outside the gate**, on Sepolia by `eth_call` (8 December 2026), SP1's deployed v6.1.0 Groth16 verifier `0xb69f2584CBcFf99a58C4e7002E8b89Af54a6f4e2` and SP1's gateway `0x397A5f7f3dBd538f23DE225B51f532c34448dA9B` (route `0x4388a21c` to `0xb69f...`, not frozen) accept both proofs and refuse swapped public values and flipped bytes. `cast estimate` of `verifyProof(programKey, publicValues, proof)` gives 250,720 gas (D1) and 250,708 (D2) on the verifier, and 258,048 and 258,036 through the gateway. These are whole-transaction estimates, the 21,000 base cost and calldata included.

## Cost

Conditions as in [Real wraps](#real-wraps-sepolia-d1-and-d2): Succinct prover network (mainnet auction), 8 December 2026, paid from a 500 PROVE deposit (Lucid budget), approved by the owner with no ceiling.

The wraps used 217.2 PROVE for D1 and D2 together (network balance 500 before, 282.8 after), about 108.6 PROVE per wrap. `request-info` shows no deduction or refund per request, so the cost comes from the balance difference. The ten requests used 565.5 billion PGU and 5.10 PROVE of base fees (`gas_used` and `base_fee` from `sekisho-wrap request-info`). So the rest is about 0.375 PROVE per billion PGU (balance change minus base fees, divided by PGU). Later on 8 December 2026, `sekisho-wrap params` read a floor of 0.38 PROVE per billion PGU. The max price per PGU was set at the SDK's suggestion then, 1.12 PROVE per billion PGU; the auction charged far less.

The network reserves gas limit x max price + base fee before it accepts a request, and refuses the request if the balance is lower. `--stage-gas-limit` is shared by the key, leaf, request and parent stages (there is no per-stage flag), so the parent reserves the same ceiling as the request stage. With `--stage-gas-limit 300000000000`, D2's parent request (336.46 PROVE reserved) was refused at a balance of 284.83. A second run on the same output directory with `--stage-gas-limit 3000000000` reused the saved key, leaf and request proofs and paid only for the parent and the aggregation. `prove` reuses a saved proof only for the same ELF, mode, key and run note (case, expected claim, aggregation ELF, flags), after checking it locally. To keep the reservation low, run until the request stage finishes, then rerun on the same output directory with a smaller `--stage-gas-limit`.

ethorhil's [README](https://github.com/ethorhil/flashprove-sp1-ethereum) reports about 66.6 PROVE for the full-size example in their first run, with a 64 min request stage, and 93 PROVE for W0 and W1 together in a second run, with a 104 min request stage ([S1](S1-onchain-verifier-route.md#what-others-report)). These are their own reports: no receipts, not reproduced by us, and they give no price per PGU. Ours cost about 108.6 PROVE per wrap at about 0.375 PROVE per billion PGU.

## The patch

The stage guest is upstream `cp_verify` at the pinned commit plus ethorhil's 89-line patch, reviewed in [wrapper/guest-notes](../../wrapper/guest-notes/README.md). We added no patch to the C++ code. Our own code is the Rust aggregation guest and host in `wrapper/`.

## Not done

- The small upstream example is not proved end to end with the TEST build of the aggregation guest (M4 task 3, S1 step 6). It has e = T, so only the TEST build accepts it.
- The four other Sepolia proofs (D2-w1 to D2-w4) are not wrapped and have not run through the guest in execute mode; the demo only needs D1 and D2.
- No altered copy of a real Sepolia proof has run through the guest. The 4 December 2026 tamper checks (step 5) used the small example and synthetic inputs; the Sepolia altered copies went through native `cp_verify` only.
- No proof made with a stage proof that does not verify, to see A1 refuse it on the network; A1 ran on the genuine stage proofs only.
- Nothing deployed on a public chain. The gate results come from a forge test that deploys its own stack; only the checks of SP1's verifier and gateway used contracts on Sepolia, by `eth_call`. Whether M5's real route moves to a Sepolia fork is an open owner decision.
- Release `m4-sepolia-2026-12-08` is prepared locally (26 files, including `SHA256SUMS-m4-sepolia`) but not published.
- The M3 devnet proofs are not wrapped and will not be: they bind chain 31337 and the devnet gate.
