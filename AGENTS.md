# AGENTS.md

Instructions for coding agents working in this repository. Humans: read [README.md](README.md) first.

## What this is

Sekisho is a showcase: a Solidity gate that releases or locks bridge withdrawals based on an AI model's verdict, acting only on a verified proof of that verdict. It is a demonstration of a binding, not a security product.

## Read before you write code

1. [docs/PRD.md](docs/PRD.md): what we build and why, milestones M0 to M6.
2. [docs/SPEC.md](docs/SPEC.md): the contracts, the codec, the claim, the routes. It is the contract between components.
3. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the parts connect, trust boundaries.
4. The spike for your task: [S1](docs/spikes/S1-onchain-verifier-route.md) (proof route) or [S2](docs/spikes/S2-dedicated-classifier.md) (classifier).

If the spec and the code disagree, the spec wins until a decision in `docs/decisions/` changes it. If a "to confirm" item in the spec turns out false, stop, write what you found in a decision file, and ask.

## Work order

Follow the milestones. Do not start M(n+1) before M(n)'s "done when" is met and its tests pass.

- M1: `contracts/` (bridge, gate, codec, config, `MockVerifier`), unit and invariant tests, `scripts/devnet.sh`.
- M2: `pipeline/` codec mirror with the differential test, FlashProve request files, fixtures for D1 and D2.
- M3: spike S1, then the chosen adapter and its gas snapshot.
- M4: `app/`, end to end on Anvil.
- M5: testnet.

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
- Invariants S1 to S5 (SPEC § 2.2) are Foundry invariant tests and must stay green.
- The Solidity codec and `pipeline/sekisho/codec.py` must agree byte for byte; the differential test is required for any codec change.
- FlashProve is pinned at `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`. Do not upgrade the pin without a decision file.
- Use only FlashProve's exact-match policy. Clipped gap is out of scope.
- `MockVerifier` must never deploy outside Anvil. The deploy script enforces it; keep it that way.

### Claims and labels

- Say "verified", "proof-gated", "bound". Never write "provably safe", "trustless" without saying which trust is removed, or "unhackable".
- Route R2 is "attested" in the contract's route label, events, logs and UI. Never present it as a proof.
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
- Keep components independent: the gate never imports an adapter; adapters implement `IInferenceVerifier`.

## Decisions

Anything that changes the spec, a pin, a route or a parameter gets a file in `docs/decisions/` (`NNNN-short-title.md`: context, decision, consequences).
