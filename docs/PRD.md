# Sekisho: product requirements

Status: draft v1, 30 November 2026. Owner: Abdel (@AbdelStark).

## 1. One line

A bridge withdrawal leaves at once only if an AI model judged it clean and a Solidity contract checked a proof of that judgment. A withdrawal the model flags waits seven days so humans can look.

## 2. Why

Smart contract monitoring already uses machine learning: watchers score transactions and alert a security council. Two problems keep those scores out of the contract itself.

1. **The score cannot be checked.** A contract that acts on a model's verdict trusts whoever ran the model. An operator can swap the model, change the prompt, or post a verdict for a different transaction.
2. **So the score only advises.** Without a check, the safe design is to let humans act on alerts, and humans are slow. Bridge drains happen within minutes.

Proofs of inference change the first point. A prover can now show that a given reply is the output of a committed model on a given prompt, and anyone can check it without the weights ([FlashProve](https://github.com/anthropics/FlashProve) does this for Llama 4 Maverick). Sekisho is the smallest showcase that closes the loop: transaction in, model verdict out, proof checked on Ethereum, contract acts.

The point of the showcase is the binding, not the detector. A judge of what a contract does should be checkable by the contract. Sekisho shows what that takes end to end, and where it breaks.

## 3. The showcase

A mock ZK-rollup bridge on L1 holds deposits and pays out withdrawals that the rollup has finalised. Every withdrawal passes a checkpoint, the Sekisho gate:

| Verdict on the withdrawal | What the gate does |
|---|---|
| CLEAN, with a valid proof | Releases it at once (the fast path) |
| SUSPICIOUS, with a valid proof | Locks it for 7 days and emits an alert; the security council can cancel or release it |
| No valid verdict yet | Holds it; after a grace period it takes the 7-day path by default |

The model gates speed, not safety. An attacker who stops the prover gets a 7-day delay, never a release. A broken detector costs either speed (false positives) or the same exposure the bridge has today without a gate (false negatives); it never lets funds out faster than a valid CLEAN proof allows.

### The flow

1. A withdrawal is finalised on the mock bridge. The gate records it as pending and fixes its features from contract state (amount, token, share of the bridge's balance, outflow in the last hour and day, withdrawals in the window).
2. Off chain, the pipeline renders those features into a fixed prompt template: classification instructions plus the withdrawal. The contract can rebuild the same token sequence on chain, so the proof is bound to this withdrawal and no other.
3. The model, Llama 4 Maverick under FlashProve for the MVP, outputs one verdict token: SUSPICIOUS (true) or CLEAN (false).
4. FlashProve proves that this token is the committed model's top choice on that prompt.
5. The proof reaches the gate through an on-chain verifier adapter (section 7 explains why it cannot be checked directly). The gate checks the proof, the model, the prompt and the verdict, then acts.

### Demo scenarios

| # | Scenario | Expected result |
|---|---|---|
| D1 | Ordinary withdrawal: a user moves a small amount | CLEAN, proof verified, funds released in the same block as the verdict |
| D2 | Drain: an attacker forges withdrawals that empty a large share of the bridge within minutes | SUSPICIOUS, 7-day lock, council alert, council freezes it in the UI |
| D3 | Tampered proof, wrong model, or a proof for another withdrawal | Rejected on chain, no state change, the UI shows why |
| D4 | Prover offline | Withdrawal held, then moves to the 7-day path after the grace period |

### Why a model, when a rule would do here

With the MVP's features (amounts, outflow rates, counts), a hand-written rule in Solidity could flag a drain, cheaper and with no proof. That is deliberate: simple inputs keep the demo readable and the binding easy to check. The prompt describes risk patterns and gives examples; it does not state thresholds, so the model is not evaluating a rule we wrote.

A model earns its place when the inputs are ones a contract cannot judge with a rule: the L2 transactions behind a withdrawal, the code of the recipient contract, call traces, patterns across many fields at once. Each such input must be bound the same way, by a commitment the contract can check (for example, against the rollup's state root). That is roadmap work. The MVP proves the mechanism; it does not claim the model beats a rule on these features.

## 4. Users

| User | What they need from Sekisho |
|---|---|
| Ethereum protocol and app researchers | A working, honest reference for proof-gated actions: what is bound, what it costs in gas and time, where trust remains |
| Bridge and rollup teams, security councils | A concrete pattern for putting an automated check inside the contract without trusting the operator who runs it |
| Proof system builders | A real on-chain consumer with a gas budget and a binding checklist to build against |
| AI safety and verification researchers | A small, inspectable case of a model acting as a judge whose verdict a contract can check |

## 5. Goals

1. **End-to-end showcase.** D1 to D4 run on a local devnet, then live on a public testnet, from a web app.
2. **Every binding explicit.** Model, configuration, prompt, verdict and withdrawal are each bound on chain, and the spec says how. Negative controls show each binding refusing a mismatch.
3. **Honest claims.** The docs say what the proof shows and what it does not (section 9), with measured gas, proof size and latency.
4. **Pluggable verifier.** The gate talks to one verifier interface. Changing the proof route (wrapper, model, proof system) changes one adapter, not the gate.
5. **A path to formal verification.** The gate is small enough to verify formally later (roadmap).

## 6. Non-goals

- A production bridge, or a detector good enough for real funds.
- Detecting every attack. Detection quality is measured and reported, not promised.
- Hiding the model's weights. Maverick's weights are public; FlashProve's weight hiding is not used.
- A decentralised prover network, fees or incentives.
- Mainnet deployment.

## 7. The hard constraint: the proof does not fit on Ethereum

A FlashProve proof for Maverick averages 18.78 MB, and its C++ verifier takes about 21 seconds on one CPU thread ([FlashProve performance](https://github.com/anthropics/FlashProve/blob/main/guide/performance.md)). Ethereum caps a transaction at 2^24 = 16,777,216 gas ([EIP-7825](https://eips.ethereum.org/EIPS/eip-7825)), and calldata costs at least 10 gas per zero byte and 40 per non-zero byte under the floor of [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623). Posting the proof alone would cost at least 188 million gas (18.78 MB at 10 gas per byte, all bytes zero, the best case), eleven times the cap, before any verification. Direct verification in Solidity is ruled out.

So the contract checks a small proof that the FlashProve verifier accepted. Spike S1 picks the route in week one:

| Route | How | Trust added | Status |
|---|---|---|---|
| R1. zkVM wrap | Run the FlashProve verifier inside a zkVM (SP1 or RISC Zero), verify the zkVM's Groth16 proof on chain (about 250k to 300k gas) | zkVM soundness, Groth16 setup, BN254 (not post-quantum) | MVP target, if the cycle count is affordable |
| R2. Attested check | A verifier service (ideally in a TEE) runs the FlashProve verifier and signs the claim | Trust in the signer or TEE | Fallback so the stack ships; labelled "attested" everywhere it appears |
| R3. Native recursion | Compress the FlashProve proof into a small hash-based proof verified in Solidity | None beyond hashing | Research, roadmap |

See [spikes/S1-onchain-verifier-route.md](spikes/S1-onchain-verifier-route.md).

## 8. The model

**MVP: Llama 4 Maverick under FlashProve.** FlashProve proves one request at a time: up to 1,024 tokens of prompt and reply, under the exact-match policy, on one H100 ([FlashProve README](https://github.com/anthropics/FlashProve)). A yes or no classifier fits this shape well: a short fixed prompt and a one-token reply. Proofs for the scripted scenarios are made ahead of time; live proving comes after the MVP.

**Spike S2: a small dedicated classifier.** Maverick is a 400B-parameter generalist asked a narrow question. A small model trained on withdrawal features may detect better, prove faster and cost less. Candidates, including the classifiers and the dense TinyLlama path explored in [Hallmark](https://github.com/AbdelStark/hallmark) ([PR #190](https://github.com/AbdelStark/hallmark/pull/190)): see [spikes/S2-dedicated-classifier.md](spikes/S2-dedicated-classifier.md). It is likely what v1 uses.

## 9. What the proof shows, and what it does not

**It shows** that the verdict token is the committed model's top choice on the exact prompt the contract rebuilt from this withdrawal, under the pinned configuration, given the soundness of FlashProve and of the on-chain verifier route.

**It does not show:**

- That the model is a good detector. Detection quality is statistical; we measure precision and recall on a labelled set and publish them.
- That the features capture the attack. The model sees only what the gate encodes.
- That the model resists an adaptive attacker. Maverick's weights are public, so an attacker can test withdrawals offline until one passes. The 7-day path and the council remain the backstop.
- That the prover is live. A silent prover only slows withdrawals.
- Anything about the wrapper beyond its own assumptions (R1) or the signer's honesty (R2).

Words used in this project: "verified", "proof-gated", "bound". Words not used: "provably safe", "unhackable".

## 10. Requirements

### Functional

| ID | Requirement |
|---|---|
| F1 | The mock bridge accepts deposits and finalised withdrawals, and pays out only through the gate |
| F2 | The gate computes each withdrawal's features from contract state and stores a commitment to its prompt |
| F3 | The gate accepts at most one verdict per withdrawal, through `IInferenceVerifier` |
| F4 | CLEAN with a valid proof releases at once; SUSPICIOUS locks for 7 days; no verdict after the grace period means the 7-day path |
| F5 | The council can cancel a locked withdrawal or release it early; every council action emits an event |
| F6 | The pipeline watches the bridge, builds the prompt, proves, wraps or attests, and submits the verdict |
| F7 | The web app shows a bridge view, a live monitor, a council view and a proof inspector |
| F8 | Model, configuration and verifier adapter are pinned at deployment and change only through a council action with its own delay |
| F9 | Scripted scenarios D1 to D4 run with one command on a local devnet |
| F10 | The same stack deploys to a public testnet with one command |

### Quality

| ID | Requirement |
|---|---|
| Q1 | Gas per verdict under 500k (R1) and measured in CI |
| Q2 | Every binding has a negative control in the test suite (wrong model, wrong config, wrong withdrawal, wrong chain, replayed verdict, altered proof) |
| Q3 | Invariant tests: funds never leave without a valid CLEAN verdict, an expired lock or a council release; total paid out never exceeds total deposited |
| Q4 | Every number in the docs carries its source, conditions and date |
| Q5 | Fixtures (prompts, proofs, wrapped proofs) are reproducible from scripts; large files live in releases, not in git |

## 11. Milestones

| # | Milestone | Done when |
|---|---|---|
| M0 | Repository and documents | This PRD, the spec, the architecture, both spikes written |
| M1 | Contracts on a devnet | Bridge, gate and a mock verifier deploy on Anvil; Q2 and Q3 tests pass |
| M2 | Prompt codec and proofs | The contract and the pipeline produce the same token sequence for any withdrawal; Maverick proofs for D1 and D2 verify with the FlashProve verifier |
| M3 | On-chain route | S1 decided; the chosen adapter verifies D1 and D2 on Anvil; gas measured |
| M4 | Web app and end to end | D1 to D4 run from the web app on Anvil |
| M5 | Testnet demo | Deployed on Sepolia; D1 to D4 replayable live; a short recorded walkthrough |
| M6 | Roadmap | Classifier v1 (S2), live proving, formal verification of the gate with Verity |

## 12. Roadmap beyond the MVP

1. **Formal verification of the gate.** Write the gate and its state machine in [Verity](https://github.com/lfglabs-dev/verity) ([docs](https://veritylang.com)), a Lean 4 contract language whose compiler layers are proved down to Yul, and prove the invariants in Q3 and the spec's safety properties. A collaboration with the Verity team is under consideration. Their trust boundary (the Yul to bytecode step through pinned `solc`) goes into our claims.
2. **Classifier v1** from spike S2, with published detection numbers.
3. **Live proving** behind a proving gateway, with measured verdict latency.
4. **Native recursion** (R3) to drop the zkVM and pairing assumptions.
5. **Other proof-gated actions**: an agentic treasury where a model judges proposals and funds move only on a verified verdict; tamper-evident logs of agent actions anchored on Ethereum.

## 13. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The zkVM cycle count for the FlashProve verifier is too high | R1 too slow or costly | Measure on the small stored example first; fall back to R2, labelled; pursue R3 |
| FlashProve is a research artifact, not maintained | Bugs or format changes have no upstream fix | Pin a commit; keep fixtures; track the WASM and Bend ports as independent checkers |
| Maverick does not classify reliably at one token | Weak demo | Prompt engineering against a labelled set; S2 classifier |
| The prompt codec misses a tokenizer edge case | A proof for a different prompt passes | Codec conformance tests against the real tokenizer over many random withdrawals |
| Proof generation needs a large GPU host | Cost, latency | Precomputed fixtures for the MVP; S2's smaller models |
| Readers take the demo as a security product | Overclaim | Section 9 in the README; claims list in every doc |

## 14. Open questions

1. Testnet: Sepolia (default) or Hoodi.
2. Security council in the demo: one address, or a 2-of-3 Safe.
3. Grace period before a missing verdict takes the slow path: 1 hour (proposed).
4. Which proving host runs live proofs after the MVP.
