# Sekisho

**Proof-gated withdrawals for a mock Ethereum bridge.**

Sekisho lets a Solidity contract act on an AI model’s verdict for a specific withdrawal. An accepted `CLEAN` verdict releases funds immediately. An accepted `SUSPICIOUS` verdict locks the withdrawal so the security council can review it.

Sekisho (関所) takes its name from the checkpoints on Edo-period Japanese highways.

[Architecture](docs/ARCHITECTURE.md) · [Technical specification](docs/SPEC.md) · [Demo scenarios](#demo-scenarios) · [Roadmap](docs/ROADMAP.md)

## How it works

1. **Queue the withdrawal.** The mock bridge queues an operator-posted withdrawal. `SekishoGate` snapshots features from contract state, including the amount as a share of the bridge balance, recent outflows, withdrawal count and whether the recipient is new.
2. **Build the request.** The Solidity and Python codecs build the same token sequence from those features and a fixed template. The request binds the verdict to the chain, gate address and withdrawal ID.
3. **Prove the verdict.** Llama 4 Maverick produces a verdict token. [FlashProve](https://github.com/anthropics/FlashProve) proves that the token is the committed model’s top choice on the prompt under the exact-match policy.
4. **Check the claim on Ethereum.** The gate builds the expected claim digest from the request, model commitment, configuration and policy. Its configured verifier adapter checks the submission against that digest before the gate can act on the verdict. [Claim format and verifier interface](docs/SPEC.md#25-the-claim)

### Verifier routes

Posting a full FlashProve proof as calldata would exceed Ethereum’s transaction gas budget. The gate uses the same interface for each verifier route. [Proof size and gas analysis](docs/SPEC.md#27-direct-verification-is-ruled-out)

| Route | What the contract checks |
| --- | --- |
| **R1 · zkVM** | A Groth16 proof that the zkVM guest ran the pinned FlashProve verifier and accepted the claim. |
| **R2 · attested** | A registered verifier service’s signature on the claim digest. This route trusts the signer to run the FlashProve check honestly. |
| **Anvil · mock** | A configured result for exercising the gate locally. |

The proof-backed route establishes how the verdict was produced. Detector accuracy, feature coverage and resistance to adversarial inputs require separate evaluation. The bridge uses a mock operator and is intended as a demonstration with simulated funds. [Trust boundaries](docs/ARCHITECTURE.md#3-trust-boundaries) · [Classifier evaluation](docs/spikes/S2-dedicated-classifier.md)

## Demo scenarios

| Scenario | Expected behavior |
| --- | --- |
| **D1 · Ordinary withdrawal** | An accepted `CLEAN` verdict releases funds in the verdict transaction. |
| **D2 · Suspicious withdrawal** | An accepted `SUSPICIOUS` verdict locks the withdrawal for seven days from submission and emits a `Locked` event. The council can cancel it or release it early. |
| **D3 · Invalid or mismatched submission** | The gate rejects it. The withdrawal stays pending. |
| **D4 · Silent prover** | After the verdict window, anyone can move the withdrawal to the slow path. Its unlock time is seven days from queueing. |

The demo design uses precomputed proofs to exercise the on-chain flow. Lock periods and transition rules come from the gate specification. [Product requirements](docs/PRD.md#3-the-showcase) · [State machine](docs/SPEC.md#state-machine)

## Repository guide

| Path | Responsibility |
| --- | --- |
| [`contracts/`](contracts/) | Foundry project for the bridge, gate, codec, configuration and verifier adapters. |
| [`pipeline/`](pipeline/) | Python pipeline that watches withdrawals, encodes requests, checks proofs and submits verdicts. |
| [`wrapper/`](wrapper/) | Rust zkVM guest and host for the proof-backed route. |
| [`app/`](app/) | Web interface for withdrawals, monitoring, council actions and claim inspection. |
| [`fixtures/`](fixtures/) · [`scripts/`](scripts/) | Scenario inputs, proof artifact manifest and deployment tooling. |
| [`docs/`](docs/) | Requirements, specification, architecture, investigations and [decision records](docs/decisions/). |

For the on-chain verifier tradeoffs, see the [verifier route investigation](docs/spikes/S1-onchain-verifier-route.md). For the contract checks and their negative controls, see the [binding checklist](docs/SPEC.md#9-binding-checklist).

## Related work

- [FlashProve](https://github.com/anthropics/FlashProve) provides the inference proof system.
- [Hallmark](https://github.com/AbdelStark/hallmark) explores proofs of LLM answers and dedicated classifier verdicts.
- [FlashProve WASM verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) and [FlashProve Bend verifier](https://github.com/AbdelStark/flashprove-bend-verifier) are independent verifier builds.
- [Verity](https://github.com/lfglabs-dev/verity) is the Lean 4 smart contract framework considered for formal verification of the gate.
