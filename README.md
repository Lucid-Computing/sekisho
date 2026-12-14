# Sekisho

**Proof-gated withdrawals for a mock Ethereum bridge.**

Sekisho lets a Solidity contract act on an AI model’s verdict for a specific withdrawal. An accepted `CLEAN` verdict releases funds immediately, up to a cap of 5% of the bridge balance per 24 hours. An accepted `SUSPICIOUS` verdict locks the withdrawal so the security council can review it.

Sekisho (関所) takes its name from the checkpoints on Edo-period Japanese highways.

[Architecture](docs/ARCHITECTURE.md) · [Technical specification](docs/SPEC.md) · [Demo scenarios](#demo-scenarios) · [Milestones](docs/MILESTONES.md) · [Roadmap](docs/ROADMAP.md)

## How it works

1. **Queue the withdrawal.** The mock bridge queues an operator-posted withdrawal. `SekishoGate` snapshots features from contract state, including the amount as a share of the bridge balance, recent outflows, withdrawal count and whether the recipient is new.
2. **Build the request.** The Solidity and Python codecs build the same token sequence from those features and a fixed template. The request binds the verdict to the chain, gate address and withdrawal ID.
3. **Prove the verdict.** Llama 4 Maverick produces a verdict token. [FlashProve](https://github.com/anthropics/FlashProve) proves that the token is the committed model’s top choice on the prompt under the exact-match policy.
4. **Check the claim on Ethereum.** The gate builds the expected claim digest from the request, model commitment, configuration and policy. Its configured verifier adapter checks the submission against that digest before the gate can act on the verdict. [Claim format and verifier interface](docs/SPEC.md#25-the-claim)

### Proof route

Posting a full FlashProve proof as calldata would exceed Ethereum’s transaction gas budget. The pinned FlashProve verifier runs inside the SP1 zkVM, and the contract checks SP1’s Groth16 proof that it accepted the claim. No server signs on the verifier’s behalf. A mock verifier exists for local tests on Anvil only. [Proof size and gas analysis](docs/SPEC.md#27-direct-verification-is-ruled-out) · [Proof route notes](docs/spikes/S1-onchain-verifier-route.md)

The proof establishes how the verdict was produced. Detector accuracy, feature coverage and resistance to adversarial inputs require separate evaluation, so the fast path is capped by a plain contract rule that does not depend on the model. The bridge uses a mock operator and is intended as a demonstration with simulated funds. [Trust boundaries](docs/ARCHITECTURE.md#3-trust-boundaries)

## Demo scenarios

| Scenario | Expected behavior |
| --- | --- |
| **D1 · Ordinary withdrawal** | An accepted `CLEAN` verdict releases funds in the verdict transaction, within the 24-hour cap. |
| **D2 · Suspicious withdrawal** | An accepted `SUSPICIOUS` verdict locks the withdrawal for seven days from submission and emits a `Locked` event. The council can cancel it or release it early. |
| **D3 · Invalid or mismatched submission** | The gate rejects it. The withdrawal stays pending. |
| **D4 · Silent prover** | After the verdict window, anyone can move the withdrawal to the slow path. Its unlock time is seven days from queueing. |

The demo design uses precomputed proofs to exercise the on-chain flow. Lock periods and transition rules come from the gate specification. [Product requirements](docs/PRD.md#3-the-showcase) · [State machine](docs/SPEC.md#state-machine)

## Repository guide

| Path | Responsibility |
| --- | --- |
| [`contracts/`](contracts/) | Foundry project for the bridge, gate, codec, configuration and verifier adapters. |
| [`pipeline/`](pipeline/) | Python pipeline that watches withdrawals, encodes requests, checks proofs and submits verdicts. |
| [`wrapper/`](wrapper/) | SP1 guest and host that wrap the FlashProve check into a Groth16 proof. |
| [`app/`](app/) | Web interface for withdrawals, monitoring, council actions and claim inspection. |
| [`fixtures/`](fixtures/) · [`scripts/`](scripts/) | Scenario inputs, proof artifact manifest and deployment tooling. |
| [`docs/`](docs/) | Requirements, specification, architecture and the proof route notes. |

### Run it locally

```sh
make check        # contracts, pipeline, app, wrapper unit tests
make scenarios    # D1 to D4 from the CLI on a fresh Anvil devnet
make app-e2e      # the web app in Playwright: D1 to D4, then the page's own paths
make devnet       # Anvil with the stack deployed; then see app/README.md
```

The local devnet uses a mock verifier today: its verdicts are labelled "not verified by proof". FlashProve proofs of the D1 and D2 verdicts for the Sepolia chain ID, from the real Maverick weights, are wrapped in SP1 Groth16 proofs (M4). A Foundry test deploys a fresh gate with SP1's v6.1.0 Groth16 verifier: `submitVerdict` accepts both proofs and refuses each mismatch the test tries ([S1 results](docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)).

### On Sepolia

The gate runs on Sepolia, one stack per scenario, with SP1's v6.1.0 Groth16 verifier and no mock. On 9 December 2026 two verified verdicts acted on chain:

- **D1:** the `CLEAN` verdict released withdrawal 1 on the fast path. Gate [`0x8Cf53Bd5...a4c24F`](https://sepolia.etherscan.io/address/0x8Cf53Bd52C097400762A304d7f01784bE5a4c24F), verdict [transaction](https://sepolia.etherscan.io/tx/0xb7c907dabafd40e8f03e93f0198fb332967af73340d03e5ab830fef53cd355c3).
- **D2:** the `SUSPICIOUS` verdict locked withdrawal 5 for seven days. Gate [`0x7716F226...4d8A6B`](https://sepolia.etherscan.io/address/0x7716F2260Ab265e881F6225BD25F1fdC494d8A6B), verdict [transaction](https://sepolia.etherscan.io/tx/0x4e54a0e13ad39d493ec2c07e71e435eec9ab152a100fd3ce2cebd6b0144ecad0). The same day the council cancelled D2's five withdrawals, the locked one included, so their funds stay in the bridge ([cancel of withdrawal 5](https://sepolia.etherscan.io/tx/0x806a481480e48860bf9bce9cbc4fb4ed6c7569810481b8f860ae60d923a993e5)).

The contracts' source is verified on Sourcify. Every address is in [`deployments/`](deployments/). Gas, timeline and what is not done yet: [M6 in the milestones](docs/MILESTONES.md#m6-sepolia-demo) and [S1 results](docs/spikes/S1-results.md#on-sepolia-2026-12-09). [`scripts/testnet.sh`](scripts/README.md) runs each scenario, on Sepolia or on a local fork of it; `scripts/council-cancel.sh` runs the council's cancellation.

For the on-chain proof route, see the [proof route notes](docs/spikes/S1-onchain-verifier-route.md). For the contract checks and their negative controls, see the [binding checklist](docs/SPEC.md#9-binding-checklist).

## Related work

- [FlashProve](https://github.com/anthropics/FlashProve) provides the inference proof system.
- [trustless-ai/flashprove-onchain-verifier](https://github.com/trustless-ai/flashprove-onchain-verifier) and [ethorhil/flashprove-sp1-ethereum](https://github.com/ethorhil/flashprove-sp1-ethereum) wrapped the FlashProve verifier in SP1 before this project. Sekisho adds the binding of the proof to one withdrawal and a contract that acts on the verdict.
- [Hallmark](https://github.com/AbdelStark/hallmark) explores proofs of LLM answers and dedicated classifier verdicts.
- [FlashProve WASM verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) and [FlashProve Bend verifier](https://github.com/AbdelStark/flashprove-bend-verifier) are independent verifier builds.
- [Verity](https://github.com/lfglabs-dev/verity) is the Lean 4 smart contract framework considered for formal verification of the gate.
