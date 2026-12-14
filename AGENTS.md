# AGENTS.md

Instructions for coding agents working in this repository. Humans: read [README.md](README.md) first.

## What this is

Sekisho is a showcase: a Solidity gate that releases or locks bridge withdrawals based on an AI model's verdict, acting only on a verified proof of that verdict. It is a demonstration of a binding, not a security product.

## Sources of truth

Read before you write code:

1. [docs/PRD.md](docs/PRD.md): what we build and why.
2. [docs/SPEC.md](docs/SPEC.md): the contracts, the codec, the claim, the proof route. It is the contract between components.
3. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the parts connect, trust boundaries.
4. [docs/MILESTONES.md](docs/MILESTONES.md): the work plan, M1 to M6, with tasks and "done when".
5. [S1](docs/spikes/S1-onchain-verifier-route.md): the proof route (SP1) and how to reproduce it.

The docs describe the current design only. If the spec and the code disagree, the spec wins. If the spec is wrong, fix it in the same change. If a "to confirm" item in the spec turns out false, stop and ask.

## Work order

Follow [docs/MILESTONES.md](docs/MILESTONES.md). It is the only place the plan lives. M1 to M5 are complete (the prompt template is frozen at `0xd258a22f...`), and M6 ran D1 and D2 live on Sepolia. Start remaining tasks only when their "can start" condition holds, and do not close a milestone before its "done when" is met and its tests pass.

## Commands

`make check` runs the same fast checks CI runs. On a clean clone without the 28 MB Maverick `tokenizer.json` at `../sekisho-deps/tokenizer`, pass `SEKISHO_SKIP_TOKENIZER=1` (and `SEKISHO_SKIP_DIFFERENTIAL=1` when Foundry is absent).

```sh
SEKISHO_SKIP_TOKENIZER=1 make check   # contracts, pipeline, app, wrapper-core (same as CI)
make contracts                        # forge fmt --check, forge build, forge test, forge snapshot --check
make pipeline                         # uv run ruff check, ruff format --check, mypy, pytest
make app                              # pnpm lint (eslint + ABI check), pnpm test, pnpm build
make wrapper-core                     # cargo +1.99.1 fmt --check, clippy, unit tests on sekisho-wrap-core
make wrapper-unit                     # full wrapper workspace tests (builds sp1-sdk; needs protoc)
make devnet                           # scripts/devnet.sh (Anvil + deploy + seed)
make scenarios                        # D1 to D4 from the CLI on a fresh devnet
make app-e2e                          # D1 to D4 from the web app in Playwright
make score-set                        # build and verify GPU scoring requests
make wrapper                          # guest builds + execute-mode selftest (needs ../sekisho-deps)
```

## Rules

### Correctness

- Every binding in [SPEC § 9](docs/SPEC.md#9-binding-checklist) has a negative control test that shows a mismatch is refused. A new binding comes with its negative control in the same change.
- Invariants S1 to S6 (SPEC § 2.2) are Foundry invariant tests and must stay green.
- The Solidity codec and `pipeline/sekisho/codec.py` must agree byte for byte; the differential test is required for any codec change.
- FlashProve is pinned at `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`. Do not upgrade the pin without asking.
- Do not modify `wrapper/core/src` or `wrapper/guest/src` casually: any change alters the `sekisho-agg.elf` program key pinned on Sepolia (`0x0018dc82...fd3a`).
- Use only FlashProve's exact-match policy. Clipped gap is out of scope.
- `MockVerifier` must never deploy outside Anvil. The deploy script enforces it; keep it that way.

### Claims and labels

- Say "verified", "proof-gated", "bound". Never write "provably safe", "trustless" without saying which trust is removed, or "unhackable".
- The only proof route is the SP1 zkVM wrap. Do not add attested, signer or TEE routes. Do not add a second scenario or a second model: the demo stays the bridge gate with Maverick.
- Do not claim to be first to verify a FlashProve proof for Ethereum. Others did it before; the README cites them.
- Every number in docs or UI carries its source and conditions. If you measured it, say on what machine, commit and date.

### Artefacts and secrets

- Proofs, wrapped proofs, model files and datasets do not go in git. Put them in GitHub releases and record name, sha256, size and the command that made them in `fixtures/manifest.json`.
- Private keys and RPC URLs come from the environment only. Never commit `.env`.

### Spending and outward actions

- Renting GPUs, paying for proving networks or any other spend needs the owner's explicit approval first, with an estimate.
- Testnet deployments, publishing releases and anything public need the owner's approval for that action.

### Style

- Solidity: NatSpec on every external function; custom errors, not revert strings; no upgradeable proxies.
- Python: typed (`mypy --strict`), `ruff` clean, `pytest`.
- Docs: plain, short sentences, active voice, British spelling. No em dashes or en dashes.
- Keep components independent: the gate never imports a verifier adapter or concrete codec; adapters implement `IInferenceVerifier` and codecs implement `IPromptCodec`.

## Layout

| Path | What |
| --- | --- |
| `contracts/` | Foundry project: bridge, gate, config, codec, verifier adapters, unit/binding/invariant tests |
| `pipeline/` | Python package `sekisho`: codec mirror, claim hashing, prover/wrapper drivers, CLI |
| `wrapper/` | SP1 aggregation guest (`guest/`), shared checks (`core/`), and host CLI (`host/`) |
| `app/` | React/Vite/TypeScript web app: one page in a sandbox of the Sepolia stacks, with Details and Runs |
| `fixtures/` | Frozen prompt template, scenario inputs, score set, and release artefact manifest |
| `deployments/` | Recorded Sepolia contract addresses, deployment plans, and transaction logs |
| `scripts/` | Local devnet, CLI scenarios, Sepolia deploy/verify/council scripts, and GPU runbook |
| `docs/` | PRD, technical spec, architecture, milestones, roadmap, commitment record, spike results |
