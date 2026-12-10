# Contributing

Thank you for helping. Sekisho is a research showcase in the open: contributions that make the binding more correct, more reproducible or easier to verify are the most valuable.

## Prerequisites

- [Foundry](https://book.getfoundry.sh/) `v1.8.6` (`forge`, `anvil`, `cast`)
- Python 3.12+ and [uv](https://docs.astral.sh/uv/)
- Node.js 22+ and [pnpm](https://pnpm.io/) (`12.14.0`)
- Rust `1.99.1` with `rustfmt` and `clippy` (pinned in `wrapper/rust-toolchain.toml`)

## Set up

```sh
git clone https://github.com/Lucid-Computing/sekisho.git
cd sekisho
SEKISHO_SKIP_TOKENIZER=1 make check
```

`SEKISHO_SKIP_TOKENIZER=1` skips the three tokenizer conformance tests that require downloading the 28 MB Llama 4 Maverick `tokenizer.json` to `../sekisho-deps/tokenizer` (see [fixtures/template/README.md](fixtures/template/README.md)).

## Before you open a pull request

- `SEKISHO_SKIP_TOKENIZER=1 make check` passes locally (it runs the same fast checks CI runs: `contracts`, `pipeline`, `app`, `wrapper-core`).
- Every new binding comes with a negative control test showing a mismatch is refused ([docs/SPEC.md § 9](docs/SPEC.md#9-binding-checklist)).
- Foundry invariants S1 to S6 stay green, and any codec change passes the Solidity/Python differential test.
- Do not modify `wrapper/core/src` or `wrapper/guest/src` unless intentionally updating the pinned SP1 aggregation guest program key (`0x0018dc82...fd3a`).
- Every number added to docs or UI carries its unit, conditions (machine, commit, date) and source.
- No large proof artefacts, model weights, or `.env` files in git.
- Read [AGENTS.md](AGENTS.md) for full repository rules and writing style (plain sentences, British spelling, no em or en dashes).
- Large changes start as an issue so we can agree on the approach first.

## Reporting a vulnerability

Do not open a public issue. See [SECURITY.md](SECURITY.md).
