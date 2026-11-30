# Sekisho: architecture

Status: draft v1, 30 November 2026. What runs where, how the parts talk, and where trust sits. Interfaces and formats are in [SPEC.md](SPEC.md).

## 1. Components

```mermaid
flowchart TB
  subgraph L1["Ethereum (Anvil, then Sepolia)"]
    BR[MockRollupBridge]
    GT[SekishoGate]
    PC[PromptCodec]
    CF[SekishoConfig]
    VF["IInferenceVerifier adapter"]
    ZV["zkVM Groth16 verifier"]
    BR -->|"queue"| GT
    GT -->|"payout"| BR
    GT -->|"Build request tokens"| PC
    GT -->|"Read modelId, configHash, verifier"| CF
    GT -->|"verify(claimDigest, proof)"| VF
    VF -.->|"R1"| ZV
  end

  subgraph OFF["Off chain"]
    W[watch.py]
    C[codec.py]
    P[prove.py]
    FP["FlashProve prover"]
    V["Pinned cp_verify"]
    R[route.py]
    ZK["zkVM prover"]
    AT["Attester"]
    S[submit.py]
    W --> C --> P
    P <-->|"Request and proof"| FP
    P --> V --> R
    R -.->|"R1"| ZK
    R -.->|"R2"| AT
    ZK -->|"Groth16 proof"| S
    AT -->|"Signed attestation"| S
  end

  UI["Web app: Bridge, Monitor, Council, Inspector"]
  GT -->|"Queued event"| W
  S -->|"submitVerdict"| GT
  UI <--> L1
  OFF -.->|"Pipeline status"| UI
```

| Component | Language | Runs on | Role |
|---|---|---|---|
| `MockRollupBridge` | Solidity | L1 | Holds funds, takes finalised withdrawals from an operator, pays out only via the gate |
| `SekishoGate` | Solidity | L1 | Features, state machine, verdict check, council actions |
| `PromptCodec` | Solidity | L1 | Builds the request token sequence and its hash |
| `SekishoConfig` | Solidity | L1 | Pinned model, configuration, policy, template, verifier; delayed changes |
| Verifier adapters | Solidity | L1 | `MockVerifier`, `ZkVmVerifier` (R1), `AttestedVerifier` (R2) |
| Pipeline | Python | Any host | Watch, encode, prove, check, wrap or attest, submit |
| FlashProve prover | C++/CUDA | One H100 80 GB | Commits once (about 39 minutes for Maverick), proves each request |
| zkVM host and guest | Rust | GPU host for the zkVM prover | Wraps the FlashProve check into a Groth16 proof (R1) |
| Attester | Python or Rust, ideally in a TEE | Any host | Runs the FlashProve verifier and signs the claim (R2) |
| Web app | TypeScript | Browser | The demo surface |

## 2. Flows

### D1. Clean withdrawal

```mermaid
sequenceDiagram
  participant Op as Operator
  participant B as Bridge
  participant G as Gate
  participant Pl as Pipeline
  participant Pr as FlashProve prover
  participant Rt as Route (zkVM or attester)
  Op->>B: finaliseWithdrawal(token, amount, recipient, l2TxHash)
  B->>G: queue(...)
  G-->>G: compute and store Features
  G-->>Pl: Queued(id, features)
  Pl->>G: requestOf(id, CLEAN), requestOf(id, SUSPICIOUS)
  Pl->>Pl: codec.py builds the same sequences, compares
  Pl->>Pr: prompt tokens
  Pr-->>Pl: CLEAN_TOKEN, end token, and proof
  Pl->>Pl: Check cp_verify exits 0 and prints YES
  Pl->>Rt: inputs + proof
  Rt-->>Pl: Groth16 proof or signed attestation over claimDigest
  Pl->>G: submitVerdict(id, CLEAN, routeProof)
  G->>G: claimDigestOf(id, CLEAN), verifier.verify(...)
  G->>B: payout(id)
```

### D2. Drain

Same until the reply: the model answers `SUSPICIOUS_TOKEN`. `submitVerdict(id, SUSPICIOUS, ...)` sets `unlockAt = now + 7 days` and emits `Locked`. The Monitor turns the row red and the Council view shows it with Cancel and Release early.

### D3. Bad proof

`verify` returns false or reverts. The gate state does not change. The pipeline logs the failed submission; the app shows the attempted claim beside the expected one, field by field.

### D4. Silent prover

No verdict arrives. After `GRACE`, anyone calls `escalate(id)` (the pipeline's keeper does it by default) and the withdrawal locks until `queuedAt + 7 days`.

## 3. Trust boundaries

| Boundary | Assumption | Holds in MVP? |
|---|---|---|
| FlashProve protocol | Soundness proved in Lean for the Lean verifier, exact match, random-oracle model; C++ verifier tested against it, not proved | Accepted as stated by FlashProve |
| C++ verifier inside the zkVM (R1) | The guest runs the same code as the pinned `cp_verify` | To show: build reproducibility and a conformance run against the native binary |
| zkVM and Groth16 (R1) | zkVM soundness, the trusted setup of its Groth16 wrapper, BN254 discrete log | Accepted, stated; not post-quantum |
| Attester (R2) | The signer ran the verifier honestly | Trust; labelled "attested" |
| Codec | Contract and pipeline build the same request | Differential tests |
| Features | They reflect contract state at queue time | By construction; the operator cannot inject text |
| Model quality | The verdict is useful | Not a cryptographic property; measured and published |
| Council | Acts in good faith during the lock | Same as today's bridges |

## 4. Repository layout

```
sekisho/
  README.md, AGENTS.md, CLAUDE.md
  docs/
    PRD.md, SPEC.md, ARCHITECTURE.md, ROADMAP.md
    spikes/S1-onchain-verifier-route.md, spikes/S2-dedicated-classifier.md
    decisions/                      one file per decision, numbered
  contracts/                        Foundry project (src, test, script)
  pipeline/                         Python package `sekisho`
  wrapper/                          zkVM guest and host (Rust), after S1
  app/                              web app
  fixtures/                         manifest, scenarios, template; large files in releases
  scripts/                          devnet.sh, testnet.sh
  deployments/                      addresses per chain, written by scripts
```

## 5. Latency and cost, as far as known

| Step | Maverick, MVP | Source or status |
|---|---|---|
| Commit to the model | about 39 minutes, once | FlashProve performance guide |
| Prove one request | to measure; FlashProve reports about 110 prompt tokens per second at 24 requests per batch, steady state | FlashProve performance guide; single-request latency not reported there |
| Check the proof on a CPU | about 21 s, one thread | FlashProve performance guide |
| Wrap (R1) | unknown | Spike S1 |
| `submitVerdict` gas | target under 500k | Spike S1, then CI gas snapshot |

The MVP demo replays precomputed proofs, so the on-screen time from withdrawal to release is the chain's, not the prover's. The Inspector states this.
