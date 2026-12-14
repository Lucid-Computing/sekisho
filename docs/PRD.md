# Sekisho: product requirements

Status: draft v3, 3 December 2026. Owner: Abdel (@AbdelStark).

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
| CLEAN, with a valid proof | Releases it at once (the fast path), up to a cap of 5% of the bridge's balance of that token per 24 hours. Above the cap it takes the 7-day path |
| SUSPICIOUS, with a valid proof | Locks it for 7 days and emits an alert; the security council can cancel or release it |
| No valid verdict yet | Holds it; after a grace period it takes the 7-day path by default |

The model gates speed, not safety. An attacker who stops the prover gets a 7-day delay, never a release. A broken detector costs either speed (false positives) or the same exposure the bridge has today without a gate (false negatives); it never lets funds out faster than a valid CLEAN proof allows.

The cap bounds what a wrong CLEAN verdict can cost. It is a total over 24 hours, not a per-withdrawal limit, so an attacker who fools the model cannot empty the bridge in one withdrawal or by splitting it into many. The cap is a plain contract rule and does not depend on the model.

### The flow

1. A withdrawal is finalised on the mock bridge. The gate records it as pending and fixes its features from contract state (amount, token, share of the bridge's balance, outflow in the last hour and day, withdrawals in the window).
2. Off chain, the pipeline renders those features into a fixed prompt template: classification instructions plus the withdrawal. The contract can rebuild the same token sequence on chain, so the proof is bound to this withdrawal and no other.
3. The model, Llama 4 Maverick under FlashProve for the MVP, outputs one verdict token: FLAG for SUSPICIOUS (true) or CLEAN (false). The prompt uses the word FLAG because SUSPICIOUS is not a single token for Maverick's tokenizer.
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

So the contract checks a small proof that the FlashProve verifier accepted. The FlashProve verifier runs inside the SP1 zkVM, and the gate verifies SP1's Groth16 proof of that run on chain. This adds trust in SP1's soundness, its Groth16 setup and BN254 (not post-quantum).

There is no fallback where a server or a TEE signs that it checked the proof. A signature would put back the trust the showcase removes.

**Prior work.** Two third parties wrapped the FlashProve verifier in SP1 in November 2026: [trustless-ai](https://github.com/trustless-ai/flashprove-onchain-verifier) (small example, a transaction on a local Anvil chain, 312,803 gas) and [ethorhil](https://github.com/ethorhil/flashprove-sp1-ethereum) (full Maverick shape with synthetic weights, about 280 billion SP1 cycles, 66.6 PROVE or about USD 12 at their assumed 0.18 USD per PROVE, a read-only call on mainnet). These are their own reports, read on 3 December 2026. We reproduced ethorhil's mainnet check and their execute-mode cycle counts ([M1 results](spikes/M1-results.md)), not their proving time, cost or gas. Our own wraps of the D1 and D2 Sepolia proofs (real Maverick weights) ran on the Succinct prover network on 8 December 2026: request stage 87.4 min (D1) and 60.4 min (D2), about 108.6 PROVE per wrap, and `submitVerdict` 469,466 gas for D1 in a Foundry test (gas measured around the call, not a full transaction, under forge's Prague gas schedule). Conditions are in [S1 results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2) and [Cost](spikes/S1-results.md#cost). On 9 December 2026 we deployed the D1 and D2 stacks on Sepolia and sent both verdicts there: the D1 CLEAN verdict released withdrawal 1 in a transaction of 748,509 gas ([tx](https://sepolia.etherscan.io/tx/0xb7c907dabafd40e8f03e93f0198fb332967af73340d03e5ab830fef53cd355c3)), and the D2 SUSPICIOUS verdict locked withdrawal 5 for 7 days in a transaction of 311,721 gas ([tx](https://sepolia.etherscan.io/tx/0x4e54a0e13ad39d493ec2c07e71e435eec9ab152a100fd3ce2cebd6b0144ecad0)). These are whole transactions under Sepolia's Amsterdam fork (receipts in `deployments/sepolia-D1.txs.json` and `sepolia-D2.txs.json`). Neither third party uses real Maverick weights, sends a state-changing transaction on a public chain, has a contract that acts on the verdict, or binds the prompt to contract state. Sekisho does not claim to be first to verify a FlashProve proof for Ethereum. Its contribution is the binding: the contract rebuilds the prompt itself and refuses every mismatch.

See [spikes/S1-onchain-verifier-route.md](spikes/S1-onchain-verifier-route.md).

## 8. The model

**Llama 4 Maverick under FlashProve.** FlashProve proves one request at a time: up to 1,024 tokens of prompt and reply, under the exact-match policy, on one H100 ([FlashProve README](https://github.com/anthropics/FlashProve)). A yes or no classifier fits this shape well: a short fixed prompt and a one-token reply. The demo replays proofs made ahead of time, from the real Maverick weights. Live proving is not part of the showcase.

The model works as a classifier. The prompt is written so that its next token is one of two fixed tokens: CLEAN, or FLAG for SUSPICIOUS. The contract never parses an answer: it rebuilds the token sequence for the claimed verdict, and the proof must match that exact sequence.

## 9. What the proof shows, and what it does not

**It shows** that the verdict token is the committed model's top choice on the exact prompt the contract rebuilt from this withdrawal, under the pinned configuration, given the soundness of FlashProve and of the SP1 wrap.

**It does not show:**

- That the committed model is exactly Llama 4 Maverick as released. FlashProve proves a quantized, fixed-point integer model. How closely it tracks the floating-point model is a measurement, not part of the proof, and a proof does not say whose weights a commitment holds ([FlashProve known limits](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/guide/known-limits.md)). We publish how the commitment was made so anyone can rebuild it.
- That the C++ verifier is sound. FlashProve's soundness is proved in Lean for its Lean verifier. The C++ verifier, which is what the SP1 guest runs, is tested against it, not proved (same source).
- That the model is a good detector. Detection quality is statistical. In the MVP only the six demo rows were scored on the integer model (6 of 6 matched; the 100 synthetic rows were not scored, see [M1 results](spikes/M1-results.md#check-5-scoring)).
- That the features capture the attack. The model sees only what the gate encodes.
- That the model resists an adaptive attacker. Maverick's weights are public, so an attacker can test withdrawals offline until one passes. The fast-path cap bounds what that can release; the 7-day path and the council remain the backstop.
- That the prover is live. A silent prover only slows withdrawals.
- Anything about the wrapper beyond its own assumptions: SP1's soundness, its Groth16 setup and BN254.

Words used in this project: "verified", "proof-gated", "bound". Words not used: "provably safe", "unhackable".

## 10. Requirements

### Functional

| ID | Requirement |
|---|---|
| F1 | The mock bridge accepts deposits and finalised withdrawals, and pays out only through the gate |
| F2 | The gate computes each withdrawal's features from contract state and stores a commitment to its prompt |
| F3 | The gate accepts at most one verdict per withdrawal, through `IInferenceVerifier` |
| F4 | CLEAN with a valid proof releases at once, up to 5% of the bridge's balance of that token per 24 hours; above the cap, SUSPICIOUS, or no verdict after the grace period means the 7-day path |
| F5 | The council can cancel a locked withdrawal or release it early; every council action emits an event |
| F6 | The pipeline watches the bridge, builds the prompt, proves, wraps, and submits the verdict |
| F7 | The web app shows a withdrawal's path from request to gate, every withdrawal at the gate with the council's actions, and a proof inspector |
| F8 | Model, configuration, prompt codec and verifier adapter are pinned per immutable epoch and change only through a council action with its own delay; existing withdrawals keep their queued epoch |
| F9 | Scripted scenarios D1 to D4 run with one command on a local devnet |
| F10 | The same stack deploys to a public testnet with one command |

### Quality

| ID | Requirement |
|---|---|
| Q1 | Gas per verdict under 500k and measured in CI |
| Q2 | Every binding has a negative control in the test suite (wrong model, wrong config, wrong withdrawal, wrong chain, replayed verdict, altered proof) |
| Q3 | Invariant tests: funds never leave without a valid CLEAN verdict, an expired lock or a council release; fast-path outflow never exceeds the cap; total paid out never exceeds total deposited |
| Q4 | Every number in the docs carries its source, conditions and date |
| Q5 | Fixtures (prompts, proofs, wrapped proofs) are reproducible from scripts; large files live in releases, not in git |

Q1 status: met in forge tests under the Prague gas schedule (469,466 for the D1 release, 314,038 for the D2 lock, gas around the call, 8 December 2026). Not met on Sepolia today for the release path: under the Amsterdam fork the whole D1 verdict transaction used 748,509 gas; the D2 lock used 311,721 (9 December 2026). Sources and links are in [ARCHITECTURE](ARCHITECTURE.md#5-latency-and-cost-as-far-as-known).

## 11. Milestones

The work plan is in [MILESTONES.md](MILESTONES.md): M1 checks, M2 contracts on Anvil, M3 codec and real proofs, M4 SP1 wrap on chain, M5 end to end on Anvil, M6 Sepolia demo.

## 12. Roadmap beyond the MVP

1. **Formal verification of the gate.** Write the gate and its state machine in [Verity](https://github.com/lfglabs-dev/verity) ([docs](https://veritylang.com)), a Lean 4 contract language whose compiler layers are proved down to Yul, and prove the invariants in Q3 and the spec's safety properties. Their trust boundary (the Yul to bytecode step through pinned `solc`) goes into our claims.
2. **Live proving** behind a proving gateway, with measured verdict latency.
3. **Native recursion** to drop the zkVM and pairing assumptions.
4. **Other proof-gated actions**: an agentic treasury where a model judges proposals and funds move only on a verified verdict; tamper-evident logs of agent actions anchored on Ethereum.

## 13. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The SP1 wrap of a full-size proof does not reproduce (memory, cycles or cost) | No on-chain proof route; there is no fallback | Done for D1 and D2: both Sepolia proofs (real Maverick weights) wrapped on the Succinct prover network and accepted by `submitVerdict` in a Foundry test, also run with `--fork-url` on Sepolia, 8 December 2026 ([S1 results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)). The D1 and D2 stacks are deployed on Sepolia, and both verdicts were accepted there on 9 December 2026 (D1 released, D2 locked; addresses in `deployments/sepolia-D1.json` and `sepolia-D2.json`). The other four Sepolia proofs are not wrapped |
| FlashProve is a research artifact, not maintained | Bugs or format changes have no upstream fix | Pin a commit; keep fixtures; track the WASM and Bend ports as independent checkers |
| Maverick does not classify reliably on single-digit tokens | Weak demo or codec rework | Test filler binding and single-digit accuracy in M1, before the template is frozen in M3; adjust the field formatting if accuracy is poor |
| The prompt codec misses a tokenizer edge case | A proof for a different prompt passes | Codec conformance tests against the real tokenizer over 10,000 random withdrawals |
| Proof generation needs a large GPU host | Cost, latency | Precomputed fixtures; the demo does not prove live |
| Readers take the demo as a security product | Overclaim | Section 9 in the README; claims list in every doc |

## 14. Open questions

1. Security council in the demo: one address, or a 2-of-3 Safe. Decided for the Sepolia deployment (M6): a dedicated council account, apart from the deployer, who is also the bridge operator ([M6](MILESTONES.md#m6-sepolia-demo)).
