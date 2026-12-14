# Sekisho: architecture

Status: draft v5, 8 December 2026. What runs where, how the parts talk, and where trust sits. Interfaces and formats are in [SPEC.md](SPEC.md).

## 1. Components

```mermaid
flowchart TB
  subgraph L1["Ethereum (Anvil, then Sepolia)"]
    BR[MockRollupBridge]
    GT[SekishoGate]
    PC["IPromptCodec / PromptCodec"]
    CF[SekishoConfig]
    VF["ZkVmVerifier (IInferenceVerifier)"]
    ZV["SP1 Groth16 verifier"]
    BR -->|"queue"| GT
    GT -->|"payout"| BR
    GT -->|"Read epoch (modelId, configHash, codec, verifier)"| CF
    GT -->|"Build request tokens"| PC
    GT -->|"verify(claimDigest, proof)"| VF
    VF --> ZV
  end

  subgraph OFF["Off chain"]
    W[watch.py]
    C[codec.py]
    P[prove.py]
    FP["FlashProve prover"]
    V["Pinned cp_verify"]
    R[wrap.py]
    ZK["SP1 prover"]
    S[submit.py]
    ST[status.py]
    W --> C --> P
    P <-->|"Request and proof"| FP
    P --> V --> R
    R --> ZK
    ZK -->|"Groth16 proof"| S
  end

  UI["Web app: the page, Details, Runs"]
  GT -->|"Queued event"| W
  S -->|"submitVerdict"| GT
  UI <--> L1
  ST -.->|"Pipeline status"| UI
```

| Component | Language | Runs on | Role |
|---|---|---|---|
| `MockRollupBridge` | Solidity | L1 | Holds ERC-20 funds (mock WETH, USDC), takes finalised withdrawals from an operator, pays out only via the gate |
| `SekishoGate` | Solidity | L1 | Features, config epoch snapshot, state machine, verdict check, fast-path cap, council actions |
| `IPromptCodec` / `PromptCodec` | Solidity | L1 | Immutable pluggable codec contract that builds the request token sequence and its hash |
| `SekishoConfig` | Solidity | L1 | Append-only immutable config epochs (model, configuration, policy, codec, templateHash, verifier); delayed council updates |
| Verifier adapters | Solidity | L1 | `ZkVmVerifier` (SP1 Groth16); `MockVerifier` for tests on Anvil |
| Pipeline | Python | Any host | Watch, encode, prove, check, wrap, submit, optional local status feed (`status.py`) |
| FlashProve prover | C++/CUDA | One H100 80 GB | Commits once (about 39 minutes for Maverick), proves each request |
| SP1 host and guests | Rust host; C++ stage guest, Rust aggregation guest | Any host; the stages and the aggregation are proved on the Succinct prover network (the host refuses local CPU and GPU proving, [wrapper/README.md](../wrapper/README.md)) | Wraps the FlashProve check into a Groth16 proof |
| Web app | TypeScript | Browser | The demo surface; decodes prompts via a compact `vocab_subset.json` map |

## 2. Flows

### D1. Clean withdrawal

```mermaid
sequenceDiagram
  participant Op as Operator
  participant B as Bridge
  participant G as Gate
  participant Pl as Pipeline
  participant Pr as FlashProve prover
  participant Rt as SP1 wrapper
  Op->>B: finaliseWithdrawal(token, amount, recipient, l2TxHash)
  B->>G: queue(...)
  G-->>G: compute and store Features
  G-->>Pl: Queued(id, features)
  Pl->>G: requestOf(id, CLEAN), requestOf(id, SUSPICIOUS)
  Pl->>Pl: codec.py builds the same sequences, compares
  Pl->>Pr: prompt tokens
  Pr-->>Pl: CLEAN, end token, and proof
  Pl->>Pl: Check cp_verify exits 0 and prints YES
  Pl->>Rt: inputs + proof
  Rt-->>Pl: Groth16 proof committing claimDigest
  Pl->>G: submitVerdict(id, CLEAN, wrappedProof)
  G->>G: claimDigestOf(id, CLEAN), verifier.verify(...)
  G->>G: Check the fast-path cap
  G->>B: payout(id)
```

If the release would push the token's fast-path outflow over 5% of the bridge's balance in 24 hours, the gate locks the withdrawal with reason `cap` and it takes the 7-day path.

### D2. Drain

Same until the reply: the model answers FLAG, the prompt word for `Verdict.Suspicious` (SPEC § 2.3). `submitVerdict(id, SUSPICIOUS, ...)` sets `unlockAt = now + 7 days` and emits `Locked`. The app shows the withdrawal as held, in red, with the council's two actions: Cancel and Release.

### D3. Bad proof

`verify` returns false or reverts. The gate state does not change. The pipeline logs the failed submission; the app shows the attempted claim beside the expected one, field by field.

### D4. Silent prover

No verdict arrives. After `GRACE`, anyone calls `escalate(id)` (the pipeline's keeper does it by default) and the withdrawal locks until `queuedAt + 7 days`.

## 3. Trust boundaries

| Boundary | Assumption | Holds in MVP? |
|---|---|---|
| FlashProve protocol | Soundness proved in Lean for the Lean verifier, exact match, random-oracle model; C++ verifier tested against it, not proved | Accepted as stated by FlashProve |
| Model commitment | The commitment ID holds the model we name. FlashProve proves a quantized, fixed-point integer model, and a proof does not say whose weights were committed | Shown in M3 for the ID: our run on one H200, 2026-12-04, gave FlashProve's published ID for the public weights, made with a published seed so anyone can rerun it ([COMMITMENT.md](COMMITMENT.md#our-run)). That a commitment holds the weights we name is still not something a proof shows. Artifacts go in `fixtures/manifest.json` |
| C++ verifier inside SP1 | The guest runs the same code as the pinned `cp_verify` | Partly shown in M1: built in linux/amd64 the stage guest ELF is byte-identical to the published one, and in execute mode its output equals native `cp_verify` on the small and full-size examples ([M1-results](spikes/M1-results.md)). Our aggregation guest commits the gate's digest in execute mode and refuses every tampered input tested; the stage proof check (A1) runs only when proving. It ran on genuine stage proofs when the Sepolia D1 and D2 proofs were wrapped on the Succinct prover network, 8 December 2026; no run has fed it a stage proof that does not verify ([wrapper/README.md](../wrapper/README.md#the-trust-argument), [S1-results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)) |
| SP1 and Groth16 | SP1's soundness, the trusted setup of its Groth16 wrapper, BN254 discrete log | Accepted, stated; not post-quantum |
| Fast-path cap | None on the model: a wrong CLEAN verdict releases at most 5% of a token's bridge balance per 24 hours | By construction; invariant S6 |
| Codec | Contract and pipeline build the same request | Differential tests |
| Features | They reflect contract state at queue time | By construction; the operator cannot inject text |
| Model quality | The verdict is useful | Not a cryptographic property; only the six demo rows were scored in the MVP ([M1 results](spikes/M1-results.md#check-5-scoring)) |
| Council | Acts in good faith during the lock | Same as today's bridges |

## 4. Repository layout

```
sekisho/
  README.md, AGENTS.md, CLAUDE.md
  docs/
    PRD.md, SPEC.md, ARCHITECTURE.md, MILESTONES.md, ROADMAP.md, COMMITMENT.md
    spikes/S1-onchain-verifier-route.md, spikes/S1-results.md, spikes/M1-results.md
  contracts/                        Foundry project (src, test, script)
  pipeline/                         Python package `sekisho`
  wrapper/                          SP1 guest and host
  app/                              web app
  fixtures/                         manifest, scenarios, template, score-set; large files in releases
  scripts/                          devnet.sh, scenarios.sh, testnet.sh, gpu/ (the GPU session runbook)
  deployments/                      addresses per chain, written by scripts
```

## 5. Latency and cost, as far as known

| Step | Maverick, MVP | Source or status |
|---|---|---|
| Commit to the model | about 39 minutes, once | FlashProve performance guide |
| Prove one request | FlashProve reports about 110 prompt tokens per second at 24 requests per batch, steady state. Ours: 162 s for one batch of six requests, start-up included | FlashProve performance guide; single-request latency not reported there. Ours: one NVIDIA H200, Hugging Face Jobs `h200x2`, FlashProve `9e2bdd8`, Sekisho `346898e` (dirty), 4 December 2026 ([scripts/gpu](../scripts/gpu/README.md#measured-on-2026-12-04)) |
| Check the proof on a CPU | about 21 s, one thread; ours: 12.09 s and 3.77 GiB natively, 18.67 s and 3.29 GiB in Linux arm64 Docker, default threads, `full-size` example | FlashProve performance guide; ours on an Apple M3 Max, 4 December 2026 ([M1-results](spikes/M1-results.md)) |
| Wrap in SP1 | Proving, ours (Sepolia D1 and D2, request creation to fulfillment): request stage 87.4 min (D1) and 60.4 min (D2); about 108.6 PROVE per wrap (217.2 PROVE for both, from the network balance). One third party reports 64 to 104 minutes for the request stage and 66.6 PROVE (about USD 12 at their assumed rate) on a prover network. Execute mode, ours: 280,086,365,287 cycles, 36 min 42 s at most, at full Maverick shape with synthetic weights; about 280.0 billion cycles per call on the real D1 and D2 proofs | Proving, ours: Succinct prover network (mainnet auction), stages compressed, aggregation Groth16 circuit v6.1.0, host on an Apple M3 Max, Sekisho working tree on `14c929d` plus the change that adds this row, 8 December 2026 ([S1-results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2), [cost](spikes/S1-results.md#cost)). Third party: [ethorhil README](https://github.com/ethorhil/flashprove-sp1-ethereum), read 3 December 2026, unreproduced ([S1](spikes/S1-onchain-verifier-route.md#what-others-report)). Execute: SP1 SDK 6.10.0 on an Apple M3 Max, 4 December 2026 for synthetic weights ([M1-results](spikes/M1-results.md)), 8 December 2026 for D1 and D2 ([S1-results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)) |
| `submitVerdict` gas | target under 500k. Ours: 466,117 for a D1 CLEAN fast-path release through `ZkVmVerifier` and SP1's v6.1.0 Groth16 verifier, with a real Groth16 proof of a test guest (not a FlashProve wrap), full transaction. With the real D1 and D2 wraps under the production key: 469,466 for the D1 CLEAN fast-path release and 314,038 for the D2 SUSPICIOUS lock, measured as the `gasleft` difference around the call in a forge test (not a full transaction), under forge's Prague gas schedule. On Sepolia, whole transactions: 748,509 for the D1 CLEAN fast-path release ([tx](https://sepolia.etherscan.io/tx/0xb7c907dabafd40e8f03e93f0198fb332967af73340d03e5ab830fef53cd355c3)) and 311,721 for the D2 SUSPICIOUS lock ([tx](https://sepolia.etherscan.io/tx/0x4e54a0e13ad39d493ec2c07e71e435eec9ab152a100fd3ce2cebd6b0144ecad0)). The target is met under the Prague schedule; on Sepolia today it is not met for the release path. One third party reports 312,803 on Anvil for a small example | Ours, test guest: Anvil 1.8.6, Apple M3 Max, 4 December 2026 ([S1-results](spikes/S1-results.md)). Ours, real wraps: `RealWrapSepolia.t.sol`, forge 1.8.6, Apple M3 Max, locally and with `--fork-url` on Sepolia, Sekisho working tree on `14c929d` plus the change that adds this row, 8 December 2026 ([S1-results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)). Ours, Sepolia: receipts' `gasUsed` in `deployments/sepolia-D1.txs.json` and `sepolia-D2.txs.json`, blocks 12298664 and 12298670, 9 December 2026; Sepolia runs the Amsterdam fork, which prices new state higher than Prague. Third party: [FlashProve issue 3](https://github.com/anthropics/FlashProve/issues/3), read 3 December 2026, unreproduced |

The demo replays precomputed proofs, so the on-screen time from withdrawal to release is the chain's, not the prover's. The app says so: its chat and its Proof step name the run on record, and nothing is proved in the tab. Live proving is not part of the showcase: our measured request stage alone took 87.4 minutes for D1 and 60.4 minutes for D2 on the Succinct prover network (request creation to fulfillment, 8 December 2026, [S1-results](spikes/S1-results.md#real-wraps-sepolia-d1-and-d2)), longer than `GRACE` (1 hour).
