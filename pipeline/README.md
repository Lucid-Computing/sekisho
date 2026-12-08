# pipeline

Python package `sekisho`: watch, encode, prove, check, wrap, submit. Spec: [docs/SPEC.md § 3](../docs/SPEC.md#3-pipeline).

## What exists now

| Module | What it does |
|---|---|
| `sekisho/codec.py` | Pure Python mirror of `PromptCodec.sol`: `request_tokens`, `request_file_bytes`, `request_hash`, `template_hash`, `decode` (with `vocab_subset.json`). Reads `fixtures/template/template.json`. Uses only `pycryptodome` |
| `sekisho/template_gen.py` | Generates the template from the pinned Llama 4 Maverick tokenizer: `template.json`, `vocab_subset.json`, `contracts/src/gate/PromptTemplate.sol`. The only module that imports `tokenizers` and `jinja2` |
| `sekisho/features_ref.py` | Reference of the gate's feature rules (SPEC § 2.2), for fixtures and tests. The pipeline itself reads features from the chain |
| `sekisho/scenarios_gen.py` | Generates `fixtures/scenarios/D1.json`, `D2.json` and `contracts/test/codec/CodecVectors.sol` |
| `sekisho/claim.py` | `modelId`, `configHash`, `requestHash` and `claimDigest` (SPEC § 2.4, § 2.5), shared with the wrapper |
| `sekisho/config.py` | Configuration from the environment only (list below). Anvil's public dev keys only on chain 31337 |
| `sekisho/chain.py` | JSON-RPC (`httpx`), ABI (`eth-abi`), local signing (`eth-account`); typed calls to the gate, bridge, config and MockVerifier; custom errors decoded by name |
| `sekisho/features.py` | Reads the stored features and the `Queued` event, builds both candidate requests with `codec.py`, and checks `requestOf`, `requestHashOf` and `claimDigestOf` byte for byte. Never recomputes features |
| `sekisho/watch.py` | `Watcher` polls `Queued` events; `Pipeline` runs one job per withdrawal: read, prove, verify, wrap, submit |
| `sekisho/prove.py` | Prover backends (`mock`, `local`, `gateway`, `offline`; `fixtures` is in `fixtures.py`) and the `cp_verify` check |
| `sekisho/wrap.py` | Drives `sekisho-wrap` (wrapper/host): `execute`, then `prove` only when the owner switched it on |
| `sekisho/submit.py` | `submitVerdict` and its receipt; arms MockVerifier on the mock route; route labels |
| `sekisho/fixtures.py` | The `fixtures` backend (precomputed proofs from `fixtures/manifest.json`) and the scripted scenarios D1 to D4 |
| `sekisho/keeper.py` | Calls `escalate` after GRACE and `finalize` after `unlockAt` |
| `sekisho/status.py` | The JSON lines journal and the HTTP status feed for the app's Monitor and Inspector |
| `sekisho/cli.py` | The `sekisho` command |

## Commands

```sh
make pipeline                                   # ruff check, ruff format --check, pytest
uv run python -m sekisho.template_gen [--check]
uv run python -m sekisho.scenarios_gen [--check]       # pins the scripts/devnet.sh gate address
```

## The `sekisho` command

```sh
uv run sekisho run [--once] [--backend B] [--no-keeper] [--status-port N | --no-status]
uv run sekisho replay D1|D2|D3|D4|all          # stage a scenario on a fresh devnet and run it
uv run sekisho prove --withdrawal N [--no-submit]
uv run sekisho status [--id N] [--json] [--serve [--port N]]
uv run sekisho keeper [--once]
make scenarios                                 # D1 to D4 from the CLI on a fresh devnet (scripts/scenarios.sh)
```

`sekisho run` polls the gate's `Queued` events. For each new withdrawal it reads the stored features, cross-checks both candidate requests against the chain, asks the prover backend for the model's verdict and its proof, checks the proof with `cp_verify`, wraps it, and sends `submitVerdict`. A job that cannot finish leaves the withdrawal Pending; the keeper escalates it after GRACE. The status feed serves JSON on `http://127.0.0.1:8787` (`/status`, `/withdrawals`, `/withdrawals/<id>`, `/journal`, `/health`), with CORS open for the app.

`DEVNET_PIPELINE=mock scripts/devnet.sh` (or `fixtures`) starts the devnet with `sekisho run` beside it.

### Prover backends

| Backend | What decides the verdict | Proof | Where |
|---|---|---|---|
| `mock` | `mock-rule-v1`, a fixed rule on the stored features standing in for the model. Not Maverick | None. The pipeline arms MockVerifier with the gate's own digest for that verdict | Anvil with MockVerifier only. Every line and every status entry says `route=mock` and "not verified by proof" |
| `fixtures` | The proved request: its token at P is the model's answer | Precomputed, from `fixtures/manifest.json` | Replay. The manifest lists the M3 release; a proof not yet downloaded to `SEKISHO_ARTIFACTS_DIR` makes the job wait with that reason and try again every 30 s, so a proof fetched later still serves it |
| `local` | The model, through `cp_prove`: both candidates go in, at most one comes back proved (exact match) | `cp_prove`, then `cp_verify` | A GPU host with the commitment (scripts/gpu). The command is built, never run on a dev machine |
| `gateway` | | | Not implemented: no gateway API is pinned yet |
| `offline` | | | No prover answers (scenario D4) |
| `auto` (default) | `mock` on an Anvil MockVerifier, else `fixtures`, chosen per job from the route of the withdrawal's epoch | | |

How `fixtures` finds a proof: it hashes the withdrawal's two candidate request files with sha256 and looks for a manifest entry of kind `request` with that digest. The proof is the entry of kind `proof` with the same file stem (`D1.req`, `D1.proof`); a precomputed wrap is the entry of kind `wrapped-proof` with that stem; it holds the exact `proof` bytes for `submitVerdict`. Files are read from `SEKISHO_ARTIFACTS_DIR` and checked against the manifest's size and sha256. Nothing is downloaded.

### Rules the pipeline keeps (SPEC § 3)

- It reads the features from the chain and never recomputes them. Before proving, it checks the gate's `requestOf`, `requestHashOf` and `claimDigestOf` against `codec.py` for both verdicts, and the `Queued` event's features against storage. Any difference stops the job.
- It verifies before it wraps: `cp_verify` on the request file it built from chain data, the zero token file, and the epoch's `modelId`; exit 0, last line `YES`, a `covered:` line with the request's r and e, `sh=8`, exact match. It also checks that `SEKISHO_FP_CONFIG_DIR` hashes to the epoch's `configHash`.
- The model's output decides the verdict. A mock verdict never goes to a real verifier.
- The wrapper's committed digest must equal the gate's `claimDigestOf(id, v)`.
- `sekisho-wrap prove` runs only with `SEKISHO_WRAP_PROVE=1` and the spend caps set; the host also needs `SEKISHO_ALLOW_PROVER_SPEND=yes`. Nothing in the pipeline sets that.

### Environment

All configuration comes from the environment. Keys and the RPC URL are never read from files.

| Variable | Use |
|---|---|
| `SEKISHO_RPC_URL` | JSON-RPC endpoint (default `http://127.0.0.1:8545`) |
| `SEKISHO_DEPLOYMENT` | deployment written by `scripts/devnet.sh`: a name under `deployments/` (default `anvil`) or a path ending in `.json`, read as the app reads it; `--deployment` overrides |
| `SEKISHO_BACKEND` | `auto`, `mock`, `fixtures`, `local`, `gateway`, `offline`; `--backend` overrides |
| `SEKISHO_SUBMITTER_KEY`, `SEKISHO_OPERATOR_KEY`, `SEKISHO_COUNCIL_KEY` | keys for verdicts and the keeper, for staging scenarios, and for the D2 cancel. On chain 31337 only, Anvil's public accounts 4, 2 and 1 are the defaults. Elsewhere a missing key is an error and an Anvil key is refused |
| `SEKISHO_WORK_DIR`, `SEKISHO_JOURNAL` | job files (request, token file, proofs, logs) and the journal |
| `SEKISHO_MANIFEST`, `SEKISHO_ARTIFACTS_DIR` | the `fixtures` backend |
| `SEKISHO_CP_VERIFY`, `SEKISHO_FP_CONFIG_DIR`, `SEKISHO_FP_IVK_DIR`, `SEKISHO_COMMITMENT_ID`, `SEKISHO_VERIFY_THREADS` | the `cp_verify` check |
| `SEKISHO_CP_PROVE`, `SEKISHO_FP_ISK_DIR`, `SEKISHO_FP_PUBLIC_SEED` | the `local` backend |
| `SEKISHO_WRAPPER_HOST`, `SEKISHO_CPV_ELF`, `SEKISHO_AGG_ELF` | `sekisho-wrap` and its two guest ELFs (defaults as `wrapper/scripts/env.sh`) |
| `SEKISHO_WRAP_PROVE`, `SEKISHO_WRAP_STAGE_GAS_LIMIT`, `SEKISHO_WRAP_AGG_GAS_LIMIT`, `SEKISHO_WRAP_MAX_PRICE_PER_PGU` | the spend switch and caps for `sekisho-wrap prove` |
| `SEKISHO_STATUS_PORT`, `SEKISHO_POLL_SECONDS` | status feed port (8787), poll interval (1 s) |

### Scenarios

`sekisho replay` posts the scenario's withdrawals as the operator, at the fixture timestamps, on a fresh devnet. If the chain is already past them, all times move by the same whole number of hours, so the features and request hashes stay the same. D3 and D4 reuse the D1 withdrawal.

| Scenario | What the run checks |
|---|---|
| D1 | Stored features and both request hashes equal the fixture; CLEAN; `Released(fast)` in the same block as the verdict; the recipient is paid |
| D2 | Five forged withdrawals, each SUSPICIOUS (prompt word FLAG) and locked until at least the verdict time plus LOCK; the council cancels all five; no WETH leaves the bridge |
| D3 | Four bad proofs for the D1 withdrawal: a request with one padding token changed, another model, another withdrawal id, the verdict swapped. Each is sent anyway, mined, reverted with `ProofRejected`, and leaves the withdrawal and both balances unchanged. Then the honest verdict passes (positive control). On the mock route a "proof" is MockVerifier accepting exactly one claim digest |
| D4 | The prover is offline; the keeper does nothing within GRACE, escalates after it (`Locked(timeout)` until `queuedAt + LOCK`), waits, then finalizes after `evm_increaseTime` (`Released(timelock)`) |

Measured on the devnet (Anvil, mock route, real `PromptCodec`), Apple M3 Max, macOS 15, forge 1.8.6 and Anvil from the same Foundry install, working tree on commit `346898e`, 4 December 2026: `make scenarios` took 5.6 s wall for all four. Gas used: `finaliseWithdrawal` (queue) 356,343; `submitVerdict` CLEAN with fast release 243,098; `submitVerdict` SUSPICIOUS with lock 85,627; a refused `submitVerdict` (reverted, mined) 77,771; `cancel` 28,104; `escalate` 31,122; `finalize` 101,688. These include MockVerifier, not the SP1 Groth16 check, so they are not the M4 `submitVerdict` gas.

## The GPU session's request set

`sekisho/score_set.py` builds the 106 requests of the full set. By default the GPU session stages only the six demo rows (D1, D2, D2-w1 to D2-w4; owner decision of 2026-12-04), scores them (M1 check 5) and proves them (M3 task 6); `SEKISHO_STAGE_ALL=1` stages all 106. D1 and D2 come from the scenario fixtures. The 100 synthetic withdrawals are seeded, and their features come from replaying a short history through `features_ref.py`. Details, classes and the pass criterion: [fixtures/score-set/README.md](../fixtures/score-set/README.md).

```sh
make score-set                                         # build fixtures/score-set/requests, then reqtool.py check
uv run python -m sekisho.score_set check               # exit 1 if the committed lists are stale
python3 sekisho/score_set.py evaluate SCORES_TSV SET_TSV   # the pass criterion; standard library only
```

`tests/test_score_set.py` checks that the build is deterministic, that D1 and D2 are the only rows to prove and match the fixture hashes, that `scripts/gpu/reqtool.py check` accepts the directory and refuses a changed file, and runs `scripts/gpu/score_requests.py` with a stand-in model to test `evaluate` end to end.

## Tests

- `tests/test_differential.py`: the required codec differential test. It builds `PromptCodec` with forge into a temporary directory, starts Anvil on a free port, deploys the codec and compares it with `codec.py` through `eth_call`: request hashes for 10,000 seeded random cases plus 12 edge cases, full token arrays and r, e for 512 cases, full request file bytes for 50, the template hash, and the custom error for each refusal. It needs `forge` and `anvil` (on `PATH` or in `~/.foundry/bin`) and fails without them; set `SEKISHO_SKIP_DIFFERENTIAL=1` to skip it instead.
- `tests/test_devnet.py`: the cross-check against chain (SPEC § 3). It runs `scripts/devnet.sh` detached on a free port, with Anvil's genesis at the scenarios' `T0`, so the stack is deployed with the real `PromptCodec` and the fixtures' gate address. It replays D1 and D2 at their timestamps and posts four more withdrawals (both tokens, a repeat recipient, two in one hour). For each one it reads the features the gate stored and checks that the gate's `requestOf`, `requestHashOf` and `claimDigestOf`, and the codec's `requestFile`, equal `codec.py` byte for byte, and that features and request hashes equal the fixture files. It removes its `deployments/pytest-<port>.json` and stops Anvil afterwards. Same tools and same `SEKISHO_SKIP_DIFFERENTIAL=1` switch as the differential test.
- `tests/test_template.py`: decoding with `vocab_subset.json` matches the template text and the real tokenizer's decode; generated files are up to date. The tokenizer tests need `tokenizer.json` (`SEKISHO_TOKENIZER_DIR`, default `../sekisho-deps/tokenizer`) and fail without it; set `SEKISHO_SKIP_TOKENIZER=1` to skip them instead.
- `tests/test_e2e.py`: D1 to D4 on Anvil from the replay code and from `sekisho replay`, plus `sekisho run --once`, `prove`, `keeper`, `status`, the HTTP feed and the `fixtures` backend with a synthetic manifest, against `scripts/devnet.sh` (evm_snapshot and evm_revert between tests). Same tools and same `SEKISHO_SKIP_DIFFERENTIAL=1` switch as the differential test.
- `tests/test_prove.py`: the `cp_verify` acceptance rule, the `local` backend with a stand-in `cp_prove`, and the pinned `cp_verify` itself on FlashProve's `accepted-proof` example (accepted; refused with one prompt token changed or another ID). That last test needs `../sekisho-deps` (`SEKISHO_DEPS_DIR`, `SEKISHO_TEST_CP_VERIFY`) and is skipped without it.
- `tests/test_prove_wrap.py`: the CASE directory and the `sekisho-wrap` command line with a stand-in host. With `SEKISHO_WRAPPER_EXECUTE=1` and a built wrapper, it also runs the real `sekisho-wrap execute` on the small example (minutes, several GiB, no spend).
- `tests/test_features.py` (and the `FakeContracts` the other unit tests use), `test_watch.py`, `test_fixtures.py`, `test_submit.py`, `test_keeper.py`, `test_status.py`, `test_cli.py`: unit tests.
- `tests/test_codec.py`, `tests/test_features_ref.py`, `tests/test_scenarios.py`: unit tests.
- `tests/test_contract_style.py`: no revert strings or `require` under `contracts/src`, `script` and `test` (AGENTS.md: custom errors).
