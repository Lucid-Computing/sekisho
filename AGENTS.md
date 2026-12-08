# AGENTS.md

Instructions for coding agents working in this repository. Humans: read [README.md](README.md) first.

## What this is

Sekisho is a showcase: a Solidity gate that releases or locks bridge withdrawals based on an AI model's verdict, acting only on a verified proof of that verdict. It is a demonstration of a binding, not a security product.

## Read before you write code

1. [docs/PRD.md](docs/PRD.md): what we build and why.
2. [docs/SPEC.md](docs/SPEC.md): the contracts, the codec, the claim, the proof route. It is the contract between components.
3. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the parts connect, trust boundaries.
4. [docs/MILESTONES.md](docs/MILESTONES.md): the work plan, M1 to M6, with tasks and "done when".
5. [S1](docs/spikes/S1-onchain-verifier-route.md): the proof route (SP1) and how to reproduce it.

The docs describe the current design only. If the spec and the code disagree, the spec wins. If the spec is wrong, fix it in the same change. If a "to confirm" item in the spec turns out false, stop and ask.

## Work order

Follow [docs/MILESTONES.md](docs/MILESTONES.md). It is the only place the plan lives. Start a milestone when its "can start" condition holds. Do not close it before its "done when" is met and its tests pass.

M1 (checks) and M2 (contracts) start now, in parallel. Do not freeze the prompt template before M1 passes.

## Commands

Each component gets a `make` target as it lands. Keep these names:

```sh
make check        # everything below that exists
make contracts    # forge fmt --check, forge build, forge test (unit + invariant), gas snapshot
make pipeline     # uv run ruff check, uv run pytest
make app          # pnpm lint, pnpm test, pnpm build
make devnet       # scripts/devnet.sh
```

## Rules

### Correctness

- Every binding in [SPEC § 9](docs/SPEC.md#9-binding-checklist) has a negative control test that shows a mismatch is refused. A new binding comes with its negative control in the same change.
- Invariants S1 to S6 (SPEC § 2.2) are Foundry invariant tests and must stay green.
- The Solidity codec and `pipeline/sekisho/codec.py` must agree byte for byte; the differential test is required for any codec change.
- FlashProve is pinned at `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`. Do not upgrade the pin without asking.
- Use only FlashProve's exact-match policy. Clipped gap is out of scope.
- `MockVerifier` must never deploy outside Anvil. The deploy script enforces it; keep it that way.

### Claims and labels

- Say "verified", "proof-gated", "bound". Never write "provably safe", "trustless" without saying which trust is removed, or "unhackable".
- The only proof route is the SP1 zkVM wrap. Do not add attested, signer or TEE routes. Do not add a second scenario or a second model: the demo stays the bridge gate with Maverick.
- Do not claim to be first to verify a FlashProve proof for Ethereum. Others did it before; the README cites them.
- Every number in docs or UI carries its source and conditions. If you measured it, say on what machine, commit and date.

### Artifacts and secrets

- Proofs, wrapped proofs, model files and datasets do not go in git. Put them in GitHub releases and record name, sha256, size and the command that made them in `fixtures/manifest.json`.
- Private keys and RPC URLs come from the environment only. Never commit `.env`.

### Spending and outward actions

- Renting GPUs, paying for proving networks or any other spend needs the owner's explicit approval first, with an estimate.
- Testnet deployments, publishing releases and anything public need the owner's approval for that action.

### Style

- Solidity: NatSpec on every external function; custom errors, not revert strings; no upgradeable proxies.
- Python: typed, `ruff` clean, `pytest`.
- Docs: plain, short sentences, active voice. No em dashes or en dashes.
- Keep components independent: the gate never imports a verifier adapter or concrete codec; adapters implement `IInferenceVerifier` and codecs implement `IPromptCodec`.
