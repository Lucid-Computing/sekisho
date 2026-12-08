# S1 results

What the proof route ([S1](S1-onchain-verifier-route.md)) has shown so far, and what it has not. Steps 1 to 4 are in [M1-results](M1-results.md). This page covers step 5 (our guest, in SP1 execute mode) and the on-chain half of step 6. No FlashProve proof has been wrapped yet.

## Summary

| Part | State | Evidence |
|---|---|---|
| Stage guest `cpv.elf` | ethorhil's build, reused unchanged | M1 check 6: built in linux/amd64 it is byte-identical to theirs |
| Aggregation guest `sekisho-agg.elf` | Works in SP1 execute mode. Commits the gate's claim digest; refuses every tampered input tested | Below; [wrapper/README.md](../../wrapper/README.md) |
| Host `sekisho-wrap` | Builds inputs and runs everything in execute mode. `prove` is wired and has never run | `wrapper/host` |
| `ZkVmVerifier` with SP1's Groth16 verifier | Accepts a real SP1 Groth16 proof inside `submitVerdict` on Anvil; refuses every mismatch tested | Below |
| Wrap of a real FlashProve proof | Not done. Needs prover network or GPU spend, which needs the owner's approval | |
| Production program key | `0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a` | linux/amd64 reproducible build, ELF sha256 `83e8e923...021b`; three clean builds identical; selftest 23 of 23 with it (4 December 2026) |

## Conditions

Every number on this page was measured under these conditions unless a row says otherwise.

| Item | Value |
|---|---|
| Date | 4 December 2026 |
| Machine | Apple M3 Max, 36 GB RAM, macOS 15.7.3 (Darwin 24.6.0) |
| Sekisho | working tree on commit `346898e` with uncommitted changes |
| FlashProve | `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c` |
| SP1 | SDK 6.10.0. Execute mode: `LightProver::execute`, `RAYON_NUM_THREADS=4`. Proving: local CPU prover, Groth16 with native gnark, circuit v6.1.0 |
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

**The e < T rule.** Every stored exact-match example has e = T, and the production guest requires e < T. So the commits above come from a TEST build (cargo feature `allow-full-reply`) with a different program key, or from synthetic journals. The production rule is tested on synthetic calls; the full path waits for wrapping our own M3 proofs (M4 task 4).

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

So the Groth16 check and its calldata add about 223,000 gas. The real aggregation guest's proof goes through the same verifier with the same 32-byte public value, so we expect a similar cost for D1 and D2. That is an expectation, not a measurement.

**Refusals, all with the real verifier and proof** (`contracts/test/verifier/ZkVmVerifierGroth16.t.sol`, and on Anvil): a wrong program key; 23 flipped proof bytes (the selector and two bytes in each of the 11 words); the proof for another withdrawal; the other verdict; a replay; a verdict after GRACE. A flipped byte that puts a point off the curve makes the BN254 precompile use all the gas it is given. `ZkVmVerifier` still returns false, but such a refusal costs most of the transaction's gas limit (SPEC § 2.6).

**On Anvil.** `scripts/devnet.sh` with `VERIFIER=zkvm` and the test program key deployed the gate at its fixture address `0x0165878A...Eb8F`, with route `sp1-groth16` and SP1 verifier version v6.1.0. A flipped byte reverted with `ProofRejected`. The genuine proof was accepted (status 1, 466,117 gas), the withdrawal became Released and the recipient got 1.5 mWETH. A replay reverted with `WrongStatus`.

**This fixture breaks on purpose** when the template hash changes or when Anvil gets a real model ID or config hash: the committed digest no longer equals `claimDigestOf(1, Clean)`, and the acceptance tests fail. Regenerating it takes one local CPU proof (about 4 minutes and 13 GiB on this machine).

## Cost

Nothing was spent. No prover network was used and no account was created. We have not measured a wrap's cost. ethorhil reports 64 to 104 minutes and about USD 12 for the full-size request stage on the Succinct prover network ([S1](S1-onchain-verifier-route.md#what-others-report), unreproduced).

## The patch

The stage guest is upstream `cp_verify` at the pinned commit plus ethorhil's 89-line patch, reviewed in [wrapper/guest-notes](../../wrapper/guest-notes/README.md). We added no patch to the C++ code. Our own code is the Rust aggregation guest and host in `wrapper/`.

## Not done

- No wrap of any FlashProve proof: not the small example, not the full size, not D1 or D2. Proving the stages needs the Succinct prover network or a GPU, which needs the owner's approval with an estimate.
- A1 (the stage proof check) has never run, because only proving runs it.
- Six real proofs of Sekisho requests exist (M3, one H200, 2026-12-04), and native `cp_verify` accepts them. None has gone through the production aggregation guest yet. So the guest's e < T rule has not run on a real proof in SP1.
- `submitVerdict` gas with a real wrapped FlashProve proof is not measured.
- Nothing on a public chain.
