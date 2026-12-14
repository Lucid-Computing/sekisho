# make check runs the same fast checks CI runs, in the same order.
SHELL := /bin/bash
export PATH := $(HOME)/.foundry/bin:$(HOME)/.cargo/bin:$(PATH)

.PHONY: check contracts snapshot pipeline score-set app app-e2e devnet scenarios wrapper-core wrapper-unit wrapper

# Everything fast that CI runs. Slow or opt-in runs (app-e2e, scenarios, wrapper-unit, wrapper) stay out.
check: contracts pipeline app wrapper-core

# Foundry dependencies, gitignored (contracts/lib/). sp1-contracts gives SP1's v6.1.0 Groth16 verifier.
# forge-std is pinned too: contracts/.gas-snapshot counts its helpers' gas, so another version fails the check.
contracts/lib/forge-std:
	cd contracts && forge install foundry-rs/forge-std@v1.17.0 --no-git

contracts/lib/sp1-contracts:
	cd contracts && forge install succinctlabs/sp1-contracts@v6.1.1 --no-git

CONTRACT_DEPS := contracts/lib/forge-std contracts/lib/sp1-contracts

# The gas snapshot leaves out fuzz tests: their mean gas depends on the sampled inputs, and forge's input
# dictionary does not give the same samples on every run even with a fixed seed. forge test still runs them.
# RealWrapSepolia needs the wrapped proofs from the release (fixtures/wrapped/, git-ignored) and skips without them.
SNAPSHOT_FILTER := --no-match-test testFuzz --no-match-contract RealWrapSepolia

contracts: $(CONTRACT_DEPS)
	cd contracts && forge fmt --check
	cd contracts && forge build
	cd contracts && forge test
	cd contracts && forge snapshot --check $(SNAPSHOT_FILTER)

# Regenerate contracts/.gas-snapshot after a test or contract change.
snapshot: $(CONTRACT_DEPS)
	cd contracts && forge snapshot $(SNAPSHOT_FILTER)

pipeline: $(CONTRACT_DEPS)
	cd pipeline && uv run ruff check .
	cd pipeline && uv run ruff format --check .
	cd pipeline && uv run mypy
	cd pipeline && uv run pytest

# The GPU session's request set (fixtures/score-set/README.md): build it, then check it as the GPU host will.
score-set:
	cd pipeline && uv run python -m sekisho.score_set build
	python3 scripts/gpu/reqtool.py check fixtures/score-set/requests

app/node_modules: app/pnpm-lock.yaml
	cd app && pnpm install --frozen-lockfile
	touch app/node_modules

# The ABI check in pnpm lint reads contracts/out: run `make contracts` (or forge build) first.
app: app/node_modules
	cd app && pnpm lint && pnpm test && pnpm build

# The app in Playwright on its own fresh Anvil devnet, mock route: D1 to D4 from its Runs screen, then the page's
# own paths (app/README.md). Seven tests, 36.7 s after the build on an Apple M3 Max on 2026-12-11.
# Needs Playwright's Chromium once: cd app && pnpm exec playwright install chromium.
app-e2e: app/node_modules $(CONTRACT_DEPS)
	cd app && pnpm e2e

devnet:
	scripts/devnet.sh

# D1 to D4 from the CLI on a fresh devnet (MILESTONES M5). scripts/scenarios.sh. About 6 s.
scenarios:
	scripts/scenarios.sh

# Fast wrapper checks (same as CI): rustfmt on workspace and guest, clippy and unit tests on sekisho-wrap-core.
# The three clippy allows keep wrapper/core/src byte-identical to the Sepolia-deployed sekisho-agg.elf (0x0018dc82...fd3a).
wrapper-core:
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 fmt --all --check
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 fmt --manifest-path guest/Cargo.toml --check
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 clippy -p sekisho-wrap-core --all-targets --locked -- -D warnings -A clippy::type-complexity -A clippy::needless-range-loop -A clippy::manual-is-multiple-of
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 test -p sekisho-wrap-core --locked

# Full wrapper workspace tests (core + host, no SP1 execution). Builds sp1-sdk (several minutes) and needs protoc
# (wrapper/scripts/env.sh).
wrapper-unit:
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 fmt --all --check
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 fmt --manifest-path guest/Cargo.toml --check
	source wrapper/scripts/env.sh && cd wrapper && cargo +1.99.1 test --release --locked

# wrapper: everything in wrapper-unit, then the host and guest builds and the execute-mode selftest. Needs the
# pinned FlashProve checkout and ethorhil's cpv.elf (paths in wrapper/scripts/env.sh). The first run executes
# the stage guest for several minutes; later runs read wrapper/work/cache. Not part of make check.
# Full size: wrapper/scripts/test.sh --full-size (about 30 minutes more, 13.4 GiB peak RSS).
wrapper:
	wrapper/scripts/test.sh
