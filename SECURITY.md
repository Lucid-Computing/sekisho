# Security

## Reporting a vulnerability

Report vulnerabilities privately through [GitHub's private vulnerability reporting](https://github.com/Lucid-Computing/sekisho/security/advisories/new). Do not open a public issue.

We acknowledge reports within three working days and agree a disclosure timeline with you, normally within 90 days.

## What counts

- `SekishoGate`, `ZkVmVerifier`, `PromptCodec` or the SP1 aggregation guest (`sekisho-agg.elf`) accepting a forged, tampered, replayed or mismatched proof or claim digest.
- Any way to bypass the 5% per 24-hour fast-path cap or release funds without an accepted `CLEAN` verdict, an expired lock or a council action (invariants S1 to S6 in [docs/SPEC.md](docs/SPEC.md#22-sekishogate)).
- A byte-level divergence between Solidity `PromptCodec` and Python `pipeline/sekisho/codec.py`.
- Secrets, private keys or arbitrary code execution exposed by the pipeline, deployment scripts or CI workflows.

## Scope

In scope: `main`, the contracts, codec, pipeline, wrapper core/guest/host, and the Sepolia demo deployments recorded in `deployments/`.

Out of scope:

- `MockVerifier`, which exists for local Anvil tests only and refuses to deploy on any other chain.
- Model detection accuracy or adversarial prompt evasion (Maverick's weights are public; the fast-path cap bounds wrong `CLEAN` verdicts).
- Third-party upstream systems (`FlashProve`, `SP1`, `ethorhil/flashprove-sp1-ethereum`, `Foundry`), which should be reported to their own projects.

This is a research showcase, not a production bridge, and is not intended to hold real funds. The contracts and wrapper glue were reviewed by AI reviewers and have not undergone an independent human security audit.
