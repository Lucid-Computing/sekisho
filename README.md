# Sekisho

**Proof-gated bridge withdrawals: Llama 4 Maverick screens each withdrawal under FlashProve, SP1 wraps verification into a 356-byte Groth16 proof, and a Solidity gate acts only when the proof matches the prompt the contract rebuilt.**

Built with Llama.

[![CI](https://img.shields.io/github/actions/workflow/status/Lucid-Computing/sekisho/ci.yml?branch=main&style=for-the-badge&label=CI&logo=githubactions&logoColor=white)](https://github.com/Lucid-Computing/sekisho/actions/workflows/ci.yml)
[![Proof Route: FlashProve + SP1 Groth16](https://img.shields.io/badge/proof%20route-FlashProve%20%2B%20SP1%20Groth16-1B3BFF?style=for-the-badge)](docs/spikes/S1-onchain-verifier-route.md)
[![Code: Apache-2.0](https://img.shields.io/badge/code-Apache--2.0-D22128?style=for-the-badge&logo=apache&logoColor=white)](LICENSE)
[![Docs & Fixtures: CC BY 4.0](https://img.shields.io/badge/docs%20%26%20fixtures-CC%20BY%204.0-EF9421?style=for-the-badge&logo=creativecommons&logoColor=white)](LICENSES/CC-BY-4.0.txt)
<br>
[![Solidity 0.8.28](https://img.shields.io/badge/solidity-0.8.28-0B0B0B?style=for-the-badge&logo=solidity&logoColor=white)](contracts/foundry.toml)
[![Python 3.12+](https://img.shields.io/badge/python-3.12%2B-3776AB?style=for-the-badge&logo=python&logoColor=white)](pipeline/pyproject.toml)
[![Rust 1.99.1](https://img.shields.io/badge/rust-1.99.1-000000?style=for-the-badge&logo=rust&logoColor=white)](wrapper/rust-toolchain.toml)
[![TypeScript / pnpm](https://img.shields.io/badge/TypeScript-pnpm-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](app/package.json)
[![Releases](https://img.shields.io/github/v/release/Lucid-Computing/sekisho?style=for-the-badge&color=1B3BFF)](https://github.com/Lucid-Computing/sekisho/releases)

[At a glance](#at-a-glance) · [Quickstart](#quickstart) · [How it works](#how-it-works) · [On Sepolia](#on-sepolia) · [Limits](#limits) · [Repository layout](#repository-layout) · [Specification](docs/SPEC.md)

Sekisho lets a Solidity contract act on an AI model's verdict for a specific bridge withdrawal without trusting whoever ran the model. An accepted `CLEAN` verdict releases funds immediately, up to a contract-enforced cap of 5% of the bridge balance per 24 hours. An accepted `SUSPICIOUS` verdict locks the withdrawal for seven days so a security council can cancel or release it. If no valid verdict arrives within the one-hour grace window, the withdrawal falls back to the seven-day slow path.

Sekisho (関所) takes its name from the checkpoints on Edo-period Japanese highways. This repository is a **research showcase and MVP** with live verified verdicts on Ethereum Sepolia.

> [!IMPORTANT]
> **Demonstration of a binding, not a security product.** Sekisho replays precomputed proofs (live SP1 request-stage proving took 60.4 to 87.4 minutes, exceeding the one-hour grace window), proves a quantised integer model via FlashProve's C++ verifier (tested against, not proved equivalent to, its Lean verifier), and adds SP1, Groth16 setup and BN254 assumptions. Only the six demo rows were scored on the model, and the wrapper glue was AI-reviewed rather than human-audited. See [Limits](#limits) and [Trust boundaries](docs/ARCHITECTURE.md#3-trust-boundaries).

![How Sekisho works: MockRollupBridge queues a withdrawal in SekishoGate, PromptCodec encodes contract-state features and a domain separator into a 1,024-token request, Llama 4 Maverick outputs a CLEAN or FLAG verdict proved by FlashProve and wrapped by SP1 into a 356-byte Groth16 proof, and ZkVmVerifier verifies that proof against the gate's recomputed claim digest before releasing funds under a 5% cap or locking them for seven days.](docs/assets/overview.svg)

## At a glance

Headline measurements for the two wrapped Sepolia demo scenarios (real Llama 4 Maverick weights, exact-match policy, production `sekisho-agg.elf` key `0x0018dc82...fd3a`). Every number is from one run under its stated conditions; read [proof route results](docs/spikes/S1-results.md) before quoting a figure.

| Metric | D1 (ordinary withdrawal, `CLEAN`) | D2 (drain burst, `SUSPICIOUS`) | Conditions and source |
| --- | --- | --- | --- |
| Model commitment | `c7982f8a...1f46` | `c7982f8a...1f46` | Published FlashProve ID reproduced on 1x H200, 4 Dec 2026 ([COMMITMENT.md](docs/COMMITMENT.md#our-run)) |
| FlashProve proof size | 18.76 MB | 18.77 MB | 146 s batch of 6 proofs on 1x H200, 7 Dec 2026 ([release `m4-sepolia-2026-12-08`](https://github.com/Lucid-Computing/sekisho/releases/tag/m4-sepolia-2026-12-08)) |
| SP1 execute cycles | ~280.0 billion | ~280.0 billion | SP1 SDK 6.10.0 on Apple M3 Max, 8 Dec 2026 ([S1 results](docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)) |
| SP1 wrap latency (request stage) | 87.4 min | 60.4 min | Succinct prover network mainnet auction, 8 Dec 2026 ([S1 results](docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)) |
| SP1 wrap cost | ~108.6 PROVE | ~108.6 PROVE | 217.2 PROVE total balance delta for both wraps, 8 Dec 2026 ([Cost](docs/spikes/S1-results.md#cost)) |
| Wrapped Groth16 proof | 356 bytes | 356 bytes | SP1 v6.1.0 Groth16 (`0x4388a21c`), 32-byte `claimDigest` public value |
| Sepolia `submitVerdict` gas (whole tx) | **748,509 gas** (released 1.5 mWETH) | **311,721 gas** (locked 7 days) | Sepolia Amsterdam fork, blocks 12298664 & 12298670, 9 Dec 2026 ([On Sepolia](#on-sepolia)) |
| Forge `submitVerdict` gas (`gasleft` delta) | 469,466 gas | 314,038 gas | `RealWrapSepolia.t.sol`, forge 1.8.6 Prague schedule, 8 Dec 2026 ([S1 results](docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)) |

## Quickstart

Prerequisites: [Foundry](https://book.getfoundry.sh/) `v1.8.6` (`forge`, `anvil`, `cast`), Python 3.12+ with [uv](https://docs.astral.sh/uv/), Node.js 22+ with [pnpm](https://pnpm.io/) (`12.14.0`), and Rust `1.99.1` (`rustfmt`, `clippy`).

```sh
git clone https://github.com/Lucid-Computing/sekisho.git && cd sekisho
SEKISHO_SKIP_TOKENIZER=1 make check
```

Expected output summary (the same fast checks CI runs across contracts, pipeline, web app and wrapper core):

```text
# contracts: forge fmt --check, forge build, forge test, forge snapshot --check
# pipeline:  ruff check, ruff format --check, mypy (0 issues in 18 files), pytest (191 passed, 6 skipped)
# app:       eslint + ABI check, vitest (30 passed), tsc + vite build
# wrapper:   cargo fmt --check, clippy, sekisho-wrap-core tests (18 passed)
```

`SEKISHO_SKIP_TOKENIZER=1` skips three tokenizer conformance tests that require downloading the 28 MB Llama 4 Maverick `tokenizer.json` to `../sekisho-deps/tokenizer` ([fixtures/template/README.md](fixtures/template/README.md)).

To run the local demo flows (Anvil devnet with `MockVerifier`, labelled "not verified by proof"):

```sh
make scenarios    # D1 to D4 from the CLI on a fresh Anvil devnet (~6 s)
make app-e2e      # the web app in Playwright on Anvil: D1 to D4, then the page's own paths (install Chromium once)
make devnet       # Start Anvil with the stack deployed; then see app/README.md
```

To verify the real Sepolia wrapped proofs locally through `SekishoGate` and SP1's v6.1.0 Groth16 verifier, download `sepolia-D1.wrapped.json` and `sepolia-D2.wrapped.json` from release [`m4-sepolia-2026-12-08`](https://github.com/Lucid-Computing/sekisho/releases/tag/m4-sepolia-2026-12-08) into `fixtures/wrapped/` and run `cd contracts && forge test --match-contract RealWrapSepolia`.

## How it works

1. **Queue the withdrawal.** The mock bridge queues an operator-posted withdrawal. `SekishoGate` snapshots features from contract state, including the amount as a share of the bridge balance, recent 1-hour and 24-hour outflows, withdrawal count and whether the recipient is new.
2. **Build the request on chain.** `PromptCodec` and its Python mirror (`pipeline/sekisho/codec.py`) build the exact same 1,024-token sequence from those features and a frozen template (`0xd258a22f...`). An 80-token domain separator binds the verdict to the chain ID, gate address and withdrawal ID.
3. **Prove the verdict.** Llama 4 Maverick produces one verdict token (`CLEAN` or `FLAG` for `Verdict.Suspicious`). [FlashProve](https://github.com/anthropics/FlashProve) (pinned at `9e2bdd8`) proves that the token is the committed model's top choice on that prompt under the exact-match policy.
4. **Wrap and verify on Ethereum.** Posting an ~18.8 MB FlashProve proof as calldata would exceed Ethereum's 16,777,216-gas transaction cap by more than 11x ([direct verification analysis](docs/SPEC.md#27-direct-verification-is-ruled-out)). Instead, the pinned C++ `cp_verify` runs inside the SP1 zkVM across four stages, and our Rust aggregation guest (`sekisho-agg.elf`) checks all stages and commits `claimDigest`. `ZkVmVerifier` verifies the resulting 356-byte SP1 Groth16 proof against the digest the gate recomputed before `SekishoGate` acts. No server or TEE signs on the verifier's behalf ([claim format](docs/SPEC.md#25-the-claim) · [binding checklist](docs/SPEC.md#9-binding-checklist)).

### Demo scenarios

| Scenario | Expected behaviour |
| --- | --- |
| **D1 · Ordinary withdrawal** | An accepted `CLEAN` verdict releases funds in the verdict transaction, within the 5% per 24-hour fast-path cap. |
| **D2 · Suspicious withdrawal** | An accepted `SUSPICIOUS` verdict locks the withdrawal for seven days from submission and emits `Locked`. The security council can cancel it or release it early. |
| **D3 · Invalid or mismatched submission** | The gate rejects it with `ProofRejected`. The withdrawal stays pending. |
| **D4 · Silent prover** | After the one-hour grace window, anyone can escalate the withdrawal to the seven-day slow path. |

Lock periods, invariants S1 to S6 and transition rules are defined in [docs/SPEC.md](docs/SPEC.md#state-machine).

## On Sepolia

The stack runs on Ethereum Sepolia, one stack per scenario, with SP1's v6.1.0 Groth16 verifier and no mock. On 9 December 2026 two verified verdicts acted on chain:

- **D1:** the `CLEAN` verdict released withdrawal 1 (1.5 mWETH) on the fast path in 748,509 gas. Gate [`0x8Cf53Bd5...a4c24F`](https://sepolia.etherscan.io/address/0x8Cf53Bd52C097400762A304d7f01784bE5a4c24F), verdict [transaction](https://sepolia.etherscan.io/tx/0xb7c907dabafd40e8f03e93f0198fb332967af73340d03e5ab830fef53cd355c3).
- **D2:** the `SUSPICIOUS` verdict locked withdrawal 5 for seven days in 311,721 gas. Gate [`0x7716F226...4d8A6B`](https://sepolia.etherscan.io/address/0x7716F2260Ab265e881F6225BD25F1fdC494d8A6B), verdict [transaction](https://sepolia.etherscan.io/tx/0x4e54a0e13ad39d493ec2c07e71e435eec9ab152a100fd3ce2cebd6b0144ecad0). The same day the dedicated council account cancelled D2's five withdrawals, keeping all 1,000 mWETH in the bridge ([cancel of withdrawal 5](https://sepolia.etherscan.io/tx/0x806a481480e48860bf9bce9cbc4fb4ed6c7569810481b8f860ae60d923a993e5)).

All 17 contracts are verified on Sourcify. Every address, deployment plan and transaction receipt is recorded in [`deployments/`](deployments/). Gas breakdown, Amsterdam-fork context and remaining work are in [milestone M6](docs/MILESTONES.md#m6-sepolia-demo) and [Sepolia results](docs/spikes/S1-results.md#on-sepolia-2026-12-09). [`scripts/testnet.sh`](scripts/README.md) replays each scenario on a local fork of Sepolia or deploys live; `scripts/council-cancel.sh` runs council cancellations.

## Limits

A verified proof establishes that the pinned C++ FlashProve verifier accepted a verdict token from the committed quantised model on the exact prompt `SekishoGate` rebuilt. It does **not** establish:

- **Equivalence to floating-point weights or weight provenance:** FlashProve proves a fixed-point integer model, and a proof does not identify whose weights were committed ([COMMITMENT.md](docs/COMMITMENT.md)).
- **C++ verifier soundness in Lean:** FlashProve's soundness theorem is proved for its Lean verifier; the C++ `cp_verify` run inside SP1 is tested against it, not proved.
- **Detector quality or adversarial robustness:** Maverick's weights are public and only the six demo rows were scored on the integer model (the 100 synthetic rows were not scored, [M1 results](docs/spikes/M1-results.md#check-5-scoring)). The 5% per 24-hour contract cap bounds exposure from wrong `CLEAN` verdicts without depending on the model.
- **Live proving latency:** wrapping took 60.4 to 87.4 minutes for the request stage alone, so the demo replays precomputed proofs.
- **Assumptions beyond SP1:** the wrap adds SP1 zkVM soundness, Groth16 trusted setup and BN254 (not post-quantum), and the glue code was AI-reviewed rather than human-audited ([wrapper trust argument](wrapper/README.md#the-trust-argument)).

## Repository layout

| Path | Responsibility |
| --- | --- |
| [`contracts/`](contracts/) | Foundry project: mock bridge, `SekishoGate`, `SekishoConfig`, `PromptCodec`, `ZkVmVerifier`, `MockVerifier`, unit/binding/invariant tests. |
| [`pipeline/`](pipeline/) | Python package `sekisho`: codec mirror, claim hashing, prover and wrapper drivers, keeper, CLI and differential tests. |
| [`wrapper/`](wrapper/) | SP1 aggregation guest (`guest/`), shared checks (`core/`), and `sekisho-wrap` host CLI (`host/`). |
| [`app/`](app/) | React/Vite/TypeScript web app: one page, a withdrawal widget over a stage, in a sandbox of the Sepolia stacks, with Details and Runs behind it. |
| [`fixtures/`](fixtures/) | Frozen prompt template, scenario inputs, GPU score set and release artefact manifest (`manifest.json`). |
| [`deployments/`](deployments/) | Sepolia contract addresses, deployment plans and transaction receipts for D1 and D2. |
| [`scripts/`](scripts/) | Local devnet, CLI scenarios, Sepolia deployment/council/Sourcify scripts and GPU runbook. |
| [`docs/`](docs/) | PRD, technical specification, architecture, milestones, roadmap, commitment record and spike measurements. |

## Development

`SEKISHO_SKIP_TOKENIZER=1 make check` runs the fast contract, pipeline, app and wrapper-core checks that CI runs. See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor guidelines and [AGENTS.md](AGENTS.md) for coding-agent rules.

## Related work

- [FlashProve](https://github.com/anthropics/FlashProve) provides the inference proof system.
- [trustless-ai/flashprove-onchain-verifier](https://github.com/trustless-ai/flashprove-onchain-verifier) and [ethorhil/flashprove-sp1-ethereum](https://github.com/ethorhil/flashprove-sp1-ethereum) wrapped the FlashProve verifier in SP1 before this project. Sekisho builds on ethorhil's stage guest (`wrapper/NOTICE`) and adds on-chain prompt reconstruction, withdrawal binding and state-changing contract actions.
- [Hallmark](https://github.com/AbdelStark/hallmark) explores Circle STARK proofs of LLM answers and dedicated classifier verdicts.
- [FlashProve WASM verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) and [FlashProve Bend verifier](https://github.com/AbdelStark/flashprove-bend-verifier) are independent verifier builds.
- [Verity](https://github.com/lfglabs-dev/verity) is the Lean 4 smart contract framework considered on the [roadmap](docs/ROADMAP.md) for formal verification of `SekishoGate`.

## Citation

Use "Cite this repository" in the GitHub sidebar ([CITATION.cff](CITATION.cff)), or:

```bibtex
@software{lucid_sekisho_2026,
  title  = {Sekisho: proof-gated bridge withdrawals},
  author = {{Lucid Computing}},
  year   = {2026},
  url    = {https://github.com/Lucid-Computing/sekisho}
}
```

## Licence, security and maintainers

Code is licensed under [Apache-2.0](LICENSE); documentation and fixtures are licensed under [CC BY 4.0](LICENSES/CC-BY-4.0.txt). Third-party attributions are listed in [NOTICE](NOTICE) and [wrapper/NOTICE](wrapper/NOTICE). Built with Llama: Llama 4 Maverick is used under the [Llama 4 Community License](LICENSES/Llama-4-LICENSE.txt), Copyright © Meta Platforms, Inc. All Rights Reserved.

Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Maintained by `@AbdelStark` and `@0xChqrles` at [Lucid Computing](https://lucidcomputing.ai).
