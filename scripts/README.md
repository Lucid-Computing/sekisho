# scripts

| Path | What it does |
|---|---|
| `devnet.sh` | Starts Anvil, deploys the stack with the real `PromptCodec` and `MockVerifier`, seeds deposits, writes `deployments/anvil.json`. `make devnet` runs it. Options are in its header and in [contracts/README.md](../contracts/README.md#commands) |
| [`gpu/`](gpu/README.md) | The runbook and scripts for the GPU session: commit to the Maverick weights, score the template (M1 check 5), prove the scenario requests and check them with `cp_verify` (M3) |
| `testnet.sh` | Not written yet (M6): deploys to Sepolia with keys from the environment |

Spec: [docs/SPEC.md § 8](../docs/SPEC.md#8-deployment).
