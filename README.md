# Sekisho

**Proof-gated bridge withdrawals. An AI model screens each withdrawal, and a Solidity contract acts only on a verified proof of its verdict.**

> **Sekisho** (関所, *seh-kee-SHOW*) were the checkpoints on the highways of Edo-period Japan, where officials inspected travellers before letting them pass. This Sekisho is a checkpoint for bridge withdrawals: a model inspects each one, and the contract lets it through only with a proof of what the model said.

Status: design. Documents first, code next. Private until the demo is ready.

## What it shows

A mock ZK-rollup bridge pays withdrawals out on Ethereum. Each one passes the Sekisho gate:

| The model says | With a valid proof, the gate |
|---|---|
| CLEAN | releases the withdrawal at once |
| SUSPICIOUS | locks it for 7 days and alerts the security council |
| nothing in time | sends it down the 7-day path anyway |

The model gates speed, not safety: a missing or failed proof only slows a withdrawal down.

How a verdict reaches the contract:

1. The gate fixes the withdrawal's features from contract state (amount, share of the bridge's balance, recent outflow, counts).
2. The prompt is a fixed template with those features filled in, built as model token ids. The contract builds the same token sequence itself, so a proof only counts for this withdrawal.
3. Llama 4 Maverick answers with one token: SUSPICIOUS or CLEAN.
4. [FlashProve](https://github.com/anthropics/FlashProve) proves that token is the committed model's top choice on that prompt.
5. A proof of 18.78 MB cannot go on chain, so a small proof that the FlashProve verifier accepted it goes instead (a zkVM wrap, or a clearly labelled attested check while that is built).
6. The gate checks model, configuration, prompt and verdict, then pays out or locks.

## What the proof does and does not show

It shows that the verdict is the committed model's output on the exact prompt the contract built for this withdrawal. It does not show that the model is a good detector, that the features capture every attack, or that the model resists an attacker who tests withdrawals offline. Those are measured and published, not proved. Details: [PRD § 9](docs/PRD.md#9-what-the-proof-shows-and-what-it-does-not).

## Documents

| Document | What it holds |
|---|---|
| [PRD](docs/PRD.md) | Problem, showcase, users, goals, requirements, milestones, risks |
| [Specification](docs/SPEC.md) | Contracts, codec, claim, verifier routes, pipeline, tests, deployment, binding checklist |
| [Architecture](docs/ARCHITECTURE.md) | Components, flows, trust boundaries, latency and cost |
| [Spike S1](docs/spikes/S1-onchain-verifier-route.md) | How the contract checks the proof: zkVM wrap, attested check, native recursion |
| [Spike S2](docs/spikes/S2-dedicated-classifier.md) | A small dedicated classifier instead of Maverick |
| [Roadmap](docs/ROADMAP.md) | Formal verification with Verity, classifier v1, live proving, richer inputs |
| [Decisions](docs/decisions/) | One file per decision |

## Layout

```
contracts/   Foundry: bridge, gate, codec, config, verifier adapters
pipeline/    Python: watch, encode, prove, check, wrap or attest, submit
wrapper/     Rust zkVM guest and host (after spike S1)
app/         Web app: Bridge, Monitor, Council, Inspector, Scenarios
fixtures/    Scenario inputs and the manifest of proof artifacts (proofs live in releases)
scripts/     devnet.sh, testnet.sh
docs/        PRD, spec, architecture, spikes, roadmap, decisions
```

## Running it

Nothing runs yet. Milestone M1 adds `scripts/devnet.sh`: Anvil, contracts, seeded deposits, the pipeline in replay mode and the web app, with the four scenarios on buttons.

## Related work

- [FlashProve](https://github.com/anthropics/FlashProve): proofs of LLM inference, used here for Llama 4 Maverick.
- [Hallmark](https://github.com/AbdelStark/hallmark): proofs of LLM answers and exact classifier decisions; source of the dedicated-classifier candidates.
- [flashprove-wasm-verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) and [flashprove-bend-verifier](https://github.com/AbdelStark/flashprove-bend-verifier): independent builds of the FlashProve verifier.
- [Verity](https://github.com/lfglabs-dev/verity): formally verified smart contracts in Lean 4, for the gate's roadmap.
