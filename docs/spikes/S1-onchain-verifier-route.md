# Spike S1: how the contract checks the inference proof

Status: open. Timebox: one week. Owner: implementing agent, decision by Abdel.

## Question

Which route lets `SekishoGate` act on a FlashProve proof within one Ethereum transaction, at what gas, latency and added trust?

## What we already know

- R0, verifying the FlashProve proof directly in Solidity, is out: the proof averages 18.78 MB and calldata alone would cost at least 187.8 million gas against a 16,777,216 cap ([SPEC.md § 2.7](../SPEC.md#27-direct-verification-is-ruled-out)).
- The C++ verifier takes about 21 s on one thread and up to 3.53 GB of memory (FlashProve performance guide, pinned commit). Hashing is BLAKE2b based. That is the work a zkVM guest would replay.
- The verifier already builds outside its native toolchain: [flashprove-wasm-verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) compiles it to `wasm32-wasip1`. A second, independent implementation exists in Bend ([flashprove-bend-verifier](https://github.com/AbdelStark/flashprove-bend-verifier)).

## Routes

| Route | Mechanism | On-chain gas | Added trust | Unknowns to measure |
|---|---|---|---|---|
| R1a. SP1 | Guest runs the FlashProve verifier (C++ cross-compiled to RISC-V, or a port), Groth16 wrap, `SP1Verifier` on chain | about 270k to 300k (to measure) | SP1 soundness, Groth16 setup, BN254 | Cycle count, prover memory, wall time on one GPU host, cost per proof |
| R1b. RISC Zero | Same with a RISC Zero guest and its Groth16 verifier | about 250k to 300k (to measure) | Same, for RISC Zero | Same; C++ support in the guest |
| R2. Attested | Service runs `cp_verify`, signs `claimDigest` (EIP-712); ideally inside a TEE with a remote attestation recorded off chain | about 30k to 50k | The signer, or the TEE vendor and its attestation | TEE choice; how the UI states the label |
| R3. Native recursion | Compress the FlashProve proof into a small hash-based proof with a Solidity verifier | Unknown, likely millions | None beyond hashing | Research; out of MVP |

## Method

1. Build the pinned verifier for the zkVM target and run it on the stored example proof (`examples/accepted-proof`, small synthetic model) inside the zkVM in execute mode only. Record the cycle count. Stop if it does not build in two days; record why.
2. Run the same on one full-size proof (Maverick shape). Record cycles and memory.
3. Extrapolate proving time and cost from the zkVM's published throughput on the host we would rent, then prove the small example end to end to check the extrapolation.
4. Deploy the zkVM's verifier and `ZkVmVerifier` on Anvil; measure `submitVerdict` gas with a real wrapped proof.
5. In parallel, build `AttestedVerifier` (half a day) so M3 is never blocked.

## Decision rule

- Pick **R1** if a full-size wrap costs under about one GPU-hour and fits the zkVM's memory limits. The fixtures are precomputed, so hours of latency are acceptable for the MVP; cost and feasibility are what matter.
- Otherwise ship the demo on **R2**, labelled "attested" in the contract's route, the events and the UI, and keep R1 as M6 work with the measured numbers published.
- Record the decision in `docs/decisions/` with the numbers.

## Output

`docs/spikes/S1-results.md`: cycle counts, memory, time, cost, gas, the chosen route and why, and what would change the choice.
