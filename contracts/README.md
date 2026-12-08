# contracts

Foundry project: `MockRollupBridge`, `SekishoGate`, `SekishoConfig`, `PromptCodec`, `IInferenceVerifier`, `MockVerifier` and `ZkVmVerifier`. Spec: [docs/SPEC.md § 2](../docs/SPEC.md#2-contracts). Milestones M2 and M4.

## Layout

```
src/bridge/MockRollupBridge.sol   deposits, operator-posted withdrawals, payout only through the gate
src/gate/SekishoGate.sol          features, hourly buckets, state machine, fast-path cap, council actions
src/gate/SekishoConfig.sol        append-only config epochs, delayed council proposals
src/gate/PromptCodec.sol          the real codec; PromptTemplate.sol is its generated template, frozen on 4 December 2026 (hash unchanged)
src/verifier/MockVerifier.sol     test and Anvil-only verifier; refuses to deploy on any other chain
src/verifier/ZkVmVerifier.sol     the SP1 Groth16 route: SP1 verifier, immutable program key, public value abi.encode(claimDigest)
src/test/MockToken.sol            free-mint ERC-20 (mock WETH 18 decimals, mock USDC 6 decimals)
script/Deploy.s.sol               deploys the stack with the real PromptCodec; refuses MockVerifier and placeholders outside Anvil
script/Seed.s.sol                 mints and deposits mock tokens (Anvil only)
test/unit/                        one suite per contract
test/bindings/                    a negative control for every binding in SPEC § 9
test/invariant/                   S1 to S6 with a handler and ghost state
test/script/                      deploy script checks
test/codec/                       PromptCodec unit tests and the generated CodecVectors.sol
test/integration/RealCodec.t.sol  gate unit suite, binding controls and invariants again with the real PromptCodec,
                                  plus token-level controls (one field digit, one template token, verdict, domain)
test/integration/Scenarios.t.sol  replays fixtures/scenarios D1 and D2 through the devnet deployment
test/verifier/                    ZkVmVerifier with stand-in SP1 verifiers, and with SP1's real v6.1.0 Groth16 verifier and a
                                  real proof of a test guest (fixtures/groth16-d1.json, Groth16D1Fixture.sol)
test/claim/ClaimVector.s.sol      a forge script that returns the gate's requestHashOf and claimDigestOf (pipeline/tests/test_claim.py)
test/utils/StubCodec.sol          test-only codec; Fixture._newCodec() picks the codec the base gate tests use
test/utils/OneTokenCodec.sol      test-only: the real PromptCodec with exactly one template token changed
```

## Commands

```sh
make contracts      # from the repository root: fmt check, build, test, snapshot check
make snapshot       # regenerate .gas-snapshot (fuzz tests are left out: their mean gas is not stable)
```

`make contracts` installs `forge-std` v1.17.0 and `sp1-contracts` v6.1.1 into `lib/` (gitignored) on first run. Both are pinned: `.gas-snapshot` counts the gas of forge-std's helpers, so another forge-std version fails `forge snapshot --check`.

```sh
make devnet         # Anvil + deploy + seeded deposits; writes deployments/anvil.json
```

`scripts/devnet.sh` takes `ANVIL_PORT`, `ANVIL_TIMESTAMP` (genesis time, to replay the scenario fixtures), `DEVNET_DETACH=1` (leave Anvil running and exit), `DEVNET_NAME` (the JSON name under `deployments/`) and `CODEC` (an `IPromptCodec` already on the devnet). `VERIFIER=zkvm` with `SP1_PROGRAM_VKEY` deploys `ZkVmVerifier` instead of `MockVerifier`; `SP1_VERIFIER` names an existing SP1 verifier, otherwise SP1's v6.1.0 Groth16 verifier is deployed after the gate, so the gate keeps its address. It uses Anvil's public default accounts: 0 deployer, 1 council, 2 operator, 3 depositor. With the defaults the addresses are deterministic and the gate is `0x0165878A594ca255338adfa4d48449f69242Eb8F`, the address the scenario fixtures pin. Epoch 0 pins the real codec's template hash.

## Implementation details

These are also in [SPEC § 2](../docs/SPEC.md#2-contracts).

- Withdrawal ids start at 1. Status `None` means "no such withdrawal".
- The gate imports the `Verdict` enum as `VerdictKind`, so the spec's event name `Verdict` stays free. The ABI type is unchanged (`uint8`).
- `Locked` reasons and `Released` paths are `bytes32` labels: `suspicious`, `cap`, `timeout`; `fast`, `timelock`, `council`.
- The bridge holds the registered token list (at most 100, since `tokenIndex` is a 2-digit field). The gate reads `tokenIndexOf` from it.
- The gate's constructor trial-encodes one request per registered token with the epoch-0 codec and refuses a bridge with a token the codec cannot name (`CodecCannotEncodeToken`). `PromptCodec` names 2 tokens. Later epochs are not checked on chain: a council proposing a new codec must make sure it names every registered token.
- The bridge takes the gate's predicted address in its constructor. The gate checks in its constructor that the bridge points back to it.
- `payout` also refuses to take a token's total paid out above its total deposited, so S4 holds even if someone sends tokens to the bridge directly.
- The gate copies the council from `SekishoConfig` at deployment. `CONFIG_DELAY` lives in `SekishoConfig`, which also emits `ConfigProposed`, `ConfigCancelled` and `ConfigApplied`.
- `FAST_CAP_BPS` must be at most 10,000. `LOCK` and `GRACE` must be at most 3,650 days, and `LOCK` must be above `GRACE` (`LockNotAboveGrace`). Both slow-path locks set `unlockAt = queuedAt + LOCK`, and a `cap` lock happens at or before `queuedAt + GRACE`, so with `LOCK <= GRACE` an over-cap CLEAN verdict could be finalised in the same block. `Deploy.s.sol` checks the same, and refuses environment values that do not fit `uint64` or `uint16` (`ParameterOutOfRange`) instead of letting the cast wrap them.
- Buckets store `(uint64 hourId, uint192 amount)` in one slot; amounts saturate at `type(uint192).max`. Basis-point math never overflows.
- The gate checks `codec.templateHash() == epoch.templateHash` again at verdict time.
- Extra views: `requestHashOf`, `getWithdrawal`, `featuresOf`, `statusOf`, `withdrawalCount`, `outflow24h`, `fastOutflow24h`.

## Gas

Measured on Anvil 1.8.6 (`scripts/devnet.sh`), Apple M3 Max, macOS 15 (Darwin 24.6), working tree on top of commit `346898e`, 4 December 2026. Transaction `gasUsed`, with the real `PromptCodec` (template `0xd258a22f...`) and `MockVerifier`, so the SP1 verifier will cost more. These figures were measured before the template freeze on the same date. The freeze changed only a source comment, not the template hash: runtime gas is the same, and the regenerated `.gas-snapshot` moved by 12 gas only in tests that deploy the codec (metadata hash).

| Call | gasUsed |
|---|---|
| `finaliseWithdrawal` (bridge, includes `queue`), first withdrawal | 355,935 |
| `finaliseWithdrawal`, later withdrawal | 321,820 |
| `submitVerdict` CLEAN, fast-path release with payout | 243,098 |
| `submitVerdict` SUSPICIOUS | 85,627 |
| `PromptCodec` deployment | 1,409,832 |

`eth_estimateGas` for the views, same run: `requestHashOf` 66,072, `requestOf` 609,964. With `StubCodec` the two `submitVerdict` rows were 235,882 and 78,401 (contracts agent, same machine and date), so the real codec adds about 7,200 gas per verdict.

Inside `finaliseWithdrawal`, `queue` itself used 259,065 then 224,950 gas (forge trace, same machine and date, `StubCodec`; `queue` does not call the codec). Most of it is storage: the withdrawal (5 slots), one bucket write and 24 bucket reads. `.gas-snapshot` holds the per-test totals that `forge snapshot --check` compares.

With `ZkVmVerifier` and SP1's v6.1.0 Groth16 verifier, a D1 CLEAN fast-path `submitVerdict` used 466,117 gas on Anvil, with a real Groth16 proof of a test guest, not a FlashProve wrap (same machine and date; [S1-results](../docs/spikes/S1-results.md)).
