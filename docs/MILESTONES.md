# Sekisho: milestones

The one place for the work plan. Six milestones, M1 to M6. Each has a goal, tasks, a "done when" and the approvals it needs. What comes after M6 is in [ROADMAP.md](ROADMAP.md).

## Overview

| # | Milestone | Goal | Can start |
|---|---|---|---|
| M1 | Checks | Confirm the assumptions the design rests on, before building on them | Now |
| M2 | Contracts on Anvil | Bridge, gate, config and codec logic, tested with a mock verifier | Now, in parallel with M1 |
| M3 | Codec and real proofs | Final prompt template, and FlashProve proofs from the real Maverick weights | After M1 and M2 |
| M4 | SP1 wrap on chain | The gate accepts real wrapped proofs on Anvil | Guest work after M1; final wraps after M3 |
| M5 | End to end on Anvil | The four scenarios run from the CLI, then from the web app | Pipeline after M3; app screens after M2 |
| M6 | Sepolia demo | The same stack on a public testnet, with a real transaction | After M5 |

A milestone is done only when its "done when" is met and its tests pass. Work can start early where the table says so, but a milestone does not close before the ones it depends on.

## M1. Checks

Status: done 2026-12-04. Check 5 passed on the six demo rows (owner decision of 2026-12-04; the 100 synthetic rows were not scored). Details in [M1-results](spikes/M1-results.md).

There is no fallback proof route, so these come first. If one fails, stop and ask.

Tasks:

1. Build the pinned FlashProve `cp_verify` natively. Check it accepts the upstream example proof.
2. Change one filler token in a stored request with filler. `cp_verify` must reject it. This confirms a proof is bound to the whole request ([SPEC § 2.3](SPEC.md#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain), condition A). The stored exact-match examples have e = T and no filler, so test on `accepted-proof-clipped-gap` (the only stored proof with e < T), and at full size on our own proof in M3 task 6.
3. Find out how the next-token file enters the proof statement, what Sekisho writes there, and whether `requestHash` must commit to it (SPEC § 2.3, condition B).
4. From Maverick's tokenizer, confirm that the verdict words CLEAN and FLAG, the ten digits, the sixteen hex characters and the filler are single tokens. Write a draft prompt template.
5. Score Maverick on synthetic withdrawals with the draft template, without proofs: ordinary ones must come out CLEAN, drains FLAG (SPEC § 2.3, condition C). Use the integer model FlashProve commits to. This runs in the GPU session. It passes only on the [pass criterion](../fixtures/score-set/README.md#pass-criterion-for-m1-check-5); `40_score.sh` applies it, and `50_prove.sh` refuses to prove until it has passed. By owner decision of 2026-12-04, the check scores the six demo rows; the 100 synthetic rows are optional and staged with `SEKISHO_STAGE_ALL=1`.
6. Reproduce the SP1 wrap up to execute mode: [S1](spikes/S1-onchain-verifier-route.md) steps 1 to 4.

"M1 check N" means task N above. Results are recorded in [spikes/M1-results.md](spikes/M1-results.md).

Done when:

- Each check above has a recorded yes or no, with machine, commit and date.
- A full-size proof completes in SP1 execute mode and the guest's verdict matches native `cp_verify`.
- The draft template meets the M1 check 5 [pass criterion](../fixtures/score-set/README.md#pass-criterion-for-m1-check-5): D1 CLEAN and D2 FLAG, a verdict and the end token on every row, and the per-class floor on the clear rows.

Approval needed: GPU time for task 5. Approved: it runs in the same GPU session as M3 (see M3).

## M2. Contracts on Anvil

Tasks:

1. `MockToken` (mock WETH, mock USDC) and `MockRollupBridge`.
2. `SekishoConfig`: append-only epochs, delayed council updates.
3. `SekishoGate`: features and hourly buckets, state machine, fast-path cap, council actions, events.
4. `IPromptCodec` and the `PromptCodec` logic (layout, digits, domain separator, hash) with a placeholder template. M3 puts in the real one.
5. `IInferenceVerifier` and `MockVerifier`.
6. Tests: unit tests, invariants S1 to S6, and a negative control for every binding in [SPEC § 9](SPEC.md#9-binding-checklist).
7. `Deploy.s.sol` (refuses `MockVerifier` outside Anvil), `scripts/devnet.sh`, `make contracts`, gas snapshot.

Done when:

- `make contracts` is green.
- `scripts/devnet.sh` starts Anvil with the stack deployed and deposits seeded.

Approval needed: none.

## M3. Codec and real proofs

Status: done 2026-12-04. The GPU session of 2026-12-04 committed to the real weights and got FlashProve's published commitment ID, M1 check 5 passed, and six proofs (D1, D2, D2-w1 to D2-w4) were accepted by native `cp_verify`, with every altered copy refused. The release files were checked again on the owner's Apple M3 Max with the pinned macOS `cp_verify` (M1 check 1): all six `YES`, about 10 s each, 2026-12-04. The proofs are in the release [`m3-proofs-2026-12-04`](https://github.com/Lucid-Computing/sekisho/releases/tag/m3-proofs-2026-12-04), and `fixtures/manifest.json` lists its 26 files.

Tasks:

1. Generate the final template from Maverick's tokenizer and chat template. Put it in `PromptCodec`. Freeze it in the same change that records M1 check 5 as passed.
2. `pipeline/sekisho/codec.py`, the Python mirror. Differential test against the contract on 10,000 random feature sets.
3. `fixtures/template/` with `vocab_subset.json`, and a test that the decoded text matches the template.
4. `fixtures/scenarios/D1.json` and `D2.json`: inputs, expected features, expected request hash for each verdict.
5. Commit to the real Maverick weights with FlashProve. Record the procedure so anyone can rebuild the commitment ID ([COMMITMENT.md](COMMITMENT.md)).
6. Prove the D1 and D2 requests, only after M1 check 5 has passed. Check both with native `cp_verify`. Check that a changed filler token is rejected on our own proof (SPEC § 2.3, condition A).
7. Upload the proofs to a GitHub release and fill `fixtures/manifest.json`. `make pipeline`.

Done when:

- The contract and the pipeline build the same tokens for any withdrawal.
- The D1 proof says CLEAN and the D2 proof says FLAG (`Verdict.Suspicious`), both from the real weights, both accepted by native `cp_verify`.
- The commitment ID that `modelId` uses is recorded as published or own ([COMMITMENT.md](COMMITMENT.md)). If it is our own fit, the proofs are checked against our own ID, and the docs and the release say "own fit, not FlashProve's published ID". The claim then rests on meaning 2 of COMMITMENT.md (rebuild from our published configuration files), not meanings 1 and 3.

The GPU session. The owner has no H100, so the session ran as one paid Hugging Face Job on the flavor `h200x2` (2x H200 141 GB, 512 GB of host memory, 46 vCPUs, $10.00 an hour, `hf jobs hardware`, read 2026-12-04). It used one H200. Job `6b12d23ddccc34da944de8c2` passed every step on 2026-12-04, in 2 h 38 min of steps (`steps.tsv`); the slow download from the Hub took 1 h 28 min of that. Billed time, from the Hugging Face job record: 9,473 s at $10.00 an hour, about $26.31. An earlier job stopped at the provision check after 82 s (about $0.23) because of two bugs in our scripts, since fixed. Total about $26.54. Upstream never measured an H200, so the fit (`KL.bin`) could have differed (checkpoint C3, `SEKISHO_FIT_DIFFERS=stop`). It did not: the commitment ID is the published one ([COMMITMENT.md](COMMITMENT.md#our-run)). Times, conditions and the fixes are in [scripts/gpu](../scripts/gpu/README.md#run-as-a-hugging-face-job); scoring is in [M1-results](spikes/M1-results.md#check-5-scoring).

Owner approval, given 2026-12-04: up to $60 on `h200x2`, `SEKISHO_FIT_DIFFERS=stop`, pass mark 0.9, and only the six demo rows (D1, D2, D2-w1 to D2-w4) scored and proved, not the 100 synthetic rows. The results are in the private bucket `0xchqrles/sekisho-m3`, folder `run-20261204T144630Z`. Publishing the release is approved, once every proof passes `cp_verify` and every altered copy is refused: both held (36 of 36 altered copies refused). A rented machine (the fallback estimate in scripts/gpu) needs its own approval.

## M4. SP1 wrap on chain

Status: tasks 1, 2 and 4 are done, and task 5 in part. The real wrapped D1 and D2 proofs pass `submitVerdict` in `contracts/test/verifier/RealWrapSepolia.t.sol`. The test deploys the whole stack fresh (CREATE3 path, chain id 11155111) and uses no contract already on Sepolia. Its 15 tests pass locally and with `--fork-url` on Sepolia (forge 1.8.6, Apple M3 Max, 2026-12-08, working tree on 14c929d plus the commit that adds this test). In-test gas, measured around the `submitVerdict` call and not a full transaction: 469,466 for D1 (CLEAN, fast-path release) and 314,038 for D2 (SUSPICIOUS, lock). The test is not in `.gas-snapshot`: it needs the release files and skips without them. The proofs are refused for every mismatch tested; the template, config epoch and policy bindings were not tested with the real proofs. The two wraps cost 217.2 PROVE together on the Succinct prover network, 2026-12-08 ([S1-results § Cost](spikes/S1-results.md#cost)). Left: the end-to-end proof of the small upstream example with the test build (task 3); the rest of task 5, that is the guest in execute mode on D2-w1 to D2-w4 and on an altered copy of a real Sepolia proof, compared with native `cp_verify` (the tamper checks of 2026-12-04 used the small example and synthetic inputs); Task 6 is done: the release [`m4-sepolia-2026-12-08`](https://github.com/Lucid-Computing/sekisho/releases/tag/m4-sepolia-2026-12-08) is published (2026-12-08, 26 files, sha256 checked against `fixtures/manifest.json` after upload). Details in [S1-results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2).

Owner decision, 2026-12-07: wrap only two proofs, made once for the Sepolia domain, instead of wrapping the M3 devnet proofs and then new Sepolia ones. The request binds chain id, gate and withdrawal id, so the M3 proofs (chain 31337, the devnet gate) can never serve Sepolia. The gates of the public demo now come from the CREATE3 path, so their addresses are known before the deployment ([SPEC § 8](SPEC.md#8-deployment)). A second GPU session proves D1 and D2 on that domain, and the same wrapped proofs serve the local rehearsal on a fork of Sepolia and the live demo. The proving route is the Succinct prover network (estimate and comparison with a rented GPU: owner discussion of 2026-12-07).

The second GPU session ran on 2026-12-07 as Hugging Face job `6b16cca9c52f69592717b0c0` on `h200x2` ($10.00 an hour, `hf jobs hardware`, read 2026-12-04), using one H200. Its steps took about 1 h 21 min (`steps.tsv`, 15:11:43Z to 16:32:44Z). Running time in the job record: 4,868 s (`hf jobs inspect`, read 2026-12-08), about $13.52 at $10.00 an hour. The results are in the private bucket `0xchqrles/sekisho-m3`, folder `run-20261207T151143Z`. The commitment ID is the published one again, the same as in M3 (`state.env`). M1 check 5 passed on the Sepolia set (`scores/m1-check5.pass`, `evaluate.log`). Native `cp_verify` accepted the six Sepolia proofs (D1, D2, D2-w1 to D2-w4) and refused every altered copy, 36 of 36 (`verify.tsv`, six altered copies per proof).

Tasks:

1. Finish the guest: an aggregation guest over the four runs of the unchanged stage guest. It recomputes `requestHash` and `configHash` from the bytes the stages opened, requires `YES` and exact match, and commits `claimDigest` ([S1](spikes/S1-onchain-verifier-route.md) step 5, [SPEC § 2.6](SPEC.md#26-iinferenceverifier-and-the-proof-route)).
2. The host in `wrapper/host`: build inputs, run in execute mode, prove, output the Groth16 proof. The prove path runs on the Succinct prover network and refuses without the owner's spend approval.
3. Deploy SP1's Groth16 verifier and `ZkVmVerifier` on Anvil, and check a real SP1 Groth16 proof through `submitVerdict`. Then prove the small upstream example end to end with the test build of the aggregation guest (the example has e = T, which the production guest refuses). Proving the stages needs prover network spend: local CPU proving of the stages is out of reach.
4. Build the production aggregation guest in linux/amd64 and record its program key. Generate the Sepolia fixtures for the demo deployer (`scenarios_gen.py --sepolia-deployer`), run a second GPU session on them (`SEKISHO_SCORE_SET_DOMAIN=sepolia`, M1 check 5 again, then `cp_prove`), and wrap its D1 and D2 proofs.
5. Tests with the real wrapped proofs: the guest matches native `cp_verify` on every fixture and on a tampered proof; every binding's negative control is refused on chain; gas snapshot of `submitVerdict`. Regenerate the test-guest proof in `contracts/test/verifier/` when the template hash or the Anvil model ID or config hash changes.
6. Complete `docs/spikes/S1-results.md`. Upload the wrapped proofs and update the manifest.

Done when:

- `submitVerdict` accepts the real wrapped D1 and D2 proofs on a local fork of Sepolia (Anvil, chain id 11155111, the CREATE3 deployment), under 500k gas.
- A wrapped proof is refused for every mismatch in the binding checklist.

Owner approvals given: the second GPU session on 2026-12-07 (`h200x2`, 6 h job timeout, cap $60), and prover network spend for the wraps on 2026-12-08, with no ceiling, paid from a deposit of 500 PROVE.

Owner approval of 2026-12-08: publishing the release. Approval still needed: the Sepolia deployment (M6).

## M5. End to end on Anvil

Status: tasks 1, 3 and 4 are done, and task 2 runs on the labelled mock route (`MockVerifier`, Anvil only): `make scenarios` and `make app-e2e` pass D1 to D4. The M3 release is published, but its devnet proofs will not be wrapped (owner decision of 2026-12-07, see M4). The only wrapped proofs, D1 and D2 from M4, bind the Sepolia domain (chain id 11155111, the CREATE3 gates). They cannot pass on the devnet, which runs at chain id 31337 (`scripts/devnet.sh`). So the real route moves to a local fork of Sepolia (owner decision of 2026-12-09): Anvil forked from Sepolia keeps chain id 11155111, so the CREATE3 gates and the wrapped proofs hold there. The mock route stays on the devnet.

Tasks:

1. Pipeline: `watch.py`, `features.py`, `prove.py`, `wrap.py`, `submit.py`, `fixtures.py` (replay mode), `status.py`, the keeper that calls `escalate`, and `cli.py`. Until wrapped proofs exist, a `mock` backend stands in for the prover on Anvil with `MockVerifier`, labelled "not verified by proof" everywhere ([SPEC § 3](SPEC.md#3-pipeline)).
2. Scenarios D1 to D4 from the CLI on Anvil (`make scenarios`) on the mock route. The real route: D1 and D2 with `ZkVmVerifier` and the wrapped proofs, on a local fork of Sepolia, with the same script as the Sepolia deployment (M6 task 2).
3. Web app: Bridge, Monitor, Council, Inspector, Scenarios.
4. Playwright tests that run D1 to D4 from the app (`make app-e2e`). `make app` and `make check`.

Done when:

- One command runs D1 to D4 from the CLI on the mock route, and one command runs D1 and D2 with `ZkVmVerifier` and the wrapped proofs on a local fork of Sepolia.
- The same four scenarios pass from the app in Playwright.

Approval needed: none.

## M6. Sepolia demo

Tasks:

1. Choose the demo council: one address or a 2-of-3 Safe.
2. `scripts/testnet.sh`: deploy with `ZkVmVerifier` through the CREATE3 path, one stack per scenario (`CREATE3_LABEL=sepolia-<name>-v1`), from the deployer the Sepolia fixtures pin. Rehearse it first on a fork of Sepolia. Write `deployments/sepolia.json`, verify the contracts on the explorer. A Sepolia version of `Seed.s.sol` (today Anvil only) makes the fixture's deposits. Before each step the script simulates the transaction; after each queue it checks `claimDigestOf` against the digest of the prepared proof and stops at the first difference. It refuses to start D2 near the end of a clock hour.
3. Run D1, D2 and D3 live. Run D4 and the lock expiry on Anvil, or on a clearly labelled short-window deployment.
4. Record the transaction hashes and the measured gas in the docs, with sources.
5. Record a short walkthrough.

Done when:

- A verdict from the real Maverick weights is accepted in a state-changing transaction on Sepolia, and the gate acts on it.
- D1 to D3 are replayable from the app.

Approval needed: the deployment, and anything made public.
