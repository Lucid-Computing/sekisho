# Changelog

All notable changes and milestone releases in Sekisho are documented here. Proof and verification artefacts are published in GitHub Releases and indexed in [fixtures/manifest.json](fixtures/manifest.json).

## [Unreleased]

### Changed

- The web app is one page, a sandbox of the Sepolia stacks: a chain in the tab replays each stack's deployment by transaction hash, and nothing is sent to Sepolia. A widget takes one withdrawal through Request, Maverick, Proof and Gate over a stage that draws the vault, the gate and the wallet. Step 1 offers the two runs on record, `Clean withdrawal` (D1) and `Try to drain` (D2). The Bridge, Monitor and Council screens are gone; Details and Runs stay. `app/scripts/site-config.mjs` writes the site's config for both stacks.

### Added

- Llama 4 attribution: "Built with Llama." in the README, the Llama 4 notice line in NOTICE, and the Llama 4 Community License in `LICENSES/Llama-4-LICENSE.txt`. The two releases' notes now say the same and attach both files.
- Succinct's mark beside `Prove verdict` and `Proved` in the web app, at Succinct's request: SP1 wraps the proof the gate checks. It never shows on the mock route.
- Live Sepolia demo deployments for scenarios D1 and D2 with SP1 v6.1.0 Groth16 verifier and no mock (9 December 2026):
  - D1 CLEAN verdict released withdrawal 1 on the fast path (`748,509` gas, block `12298664`).
  - D2 SUSPICIOUS verdict locked withdrawal 5 for seven days (`311,721` gas, block `12298670`), followed by council cancellation of withdrawals 1 to 5.
  - All 17 contracts verified on Sourcify; addresses, plans and receipts recorded in `deployments/`.
- Public site at `https://sekisho.xyz` (`app/scripts/site-config.mjs`, `app/wrangler.jsonc`), redeployed by CI after each green push to `main` (`.github/workflows/site.yml`).
- Sepolia deployment, council cancellation and Sourcify verification scripts (`scripts/testnet.sh`, `scripts/council-cancel.sh`, `scripts/verify-sepolia.sh`).
- Apache-2.0 (`LICENSE`) and CC BY 4.0 (`LICENSES/CC-BY-4.0.txt`) licences, root `NOTICE`, CI/Dependabot/OpenSSF Scorecard workflows, strict `mypy` and `wrapper-core` `clippy` checks, and community governance files.

## [m4-sepolia-2026-12-08] - 2026-12-08

### Added

- Wrapped SP1 v6.1.0 Groth16 proofs (356 bytes each, production `sekisho-agg.elf` key `0x0018dc82...fd3a`) for Sepolia scenarios D1 and D2, proved on the Succinct prover network.
- Six FlashProve proofs bound to chain ID 11155111 and CREATE3 gate addresses, plus receipts and GPU logs (26 release artefacts).
- `RealWrapSepolia.t.sol` on-chain verification and negative-control suite (`15/15` passing).

## [m3-proofs-2026-12-04] - 2026-12-04

### Added

- Frozen prompt template (`0xd258a22f...`) after M1 check 5 passed on the six demo rows (`6/6`).
- Reproduced FlashProve's published Llama 4 Maverick commitment ID (`c7982f8a...1f46`) on one H200 and generated six native FlashProve proofs (D1, D2, D2-w1 to D2-w4) accepted by pinned `cp_verify` with 36 of 36 altered copies refused.
- Prototype contracts (`MockRollupBridge`, `SekishoGate`, `SekishoConfig`, `PromptCodec`, `ZkVmVerifier`, `MockVerifier`), SP1 aggregation guest and host (`wrapper/`), Python pipeline (`pipeline/`), and local demo web app (`app/`).
