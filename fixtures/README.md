# fixtures

Scenario inputs (`scenarios/`), template token ids (`template/`), the GPU session's request set (`score-set/`) and `manifest.json`, which lists every large artifact with its sha256, size, release URL and how it was made. Proof files themselves live in GitHub releases, never in git. `contracts/test/verifier/RealWrapSepolia.t.sol` reads the wrapped proofs from `fixtures/wrapped/` (git-ignored): put the release's `sepolia-D1.wrapped.json` and `sepolia-D2.wrapped.json` there. Spec: [docs/SPEC.md § 6](../docs/SPEC.md#6-fixtures).

## template/

The prompt template, frozen on 2026-12-04 after M1 check 5 passed. See [template/README.md](template/README.md).

## score-set/

The requests the GPU session scores (M1 check 5) and proves (M3 task 6). Git holds `expected.tsv`, `set.tsv` and `sha256sums.txt`; `make score-set` builds `requests/` on demand. See [score-set/README.md](score-set/README.md).

## scenarios/

`D1.json` (an ordinary withdrawal) and `D2.json` (a drain: five forged withdrawals of 15% of the bridge each, within six minutes). Each file holds:

- the domain: chain id 31337 (Anvil), the gate address, the first withdrawal id;
- the tokens and the deposits made at `T0` (2026-12-01T12:00:00Z);
- every withdrawal: token, amount, recipient, L2 tx hash, timestamp, the bridge balance at queue time, the expected features, the expected verdict, and the request hash for each verdict. The keys `CLEAN` and `SUSPICIOUS` name the gate's verdicts; the token at P is CLEAN or FLAG ([SPEC § 2.3](../docs/SPEC.md#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain));
- `primary_withdrawal_id`: the one to prove in M3 (D1: id 1; D2: id 5, the last of the burst).

Each scenario starts from a fresh deployment by `scripts/devnet.sh`, with no other withdrawal before it. Features follow [SPEC § 2.2](../docs/SPEC.md#22-sekishogate), computed by `pipeline/sekisho/features_ref.py`. The request hashes come from `pipeline/sekisho/codec.py`.

The request hash depends on the deployment, so the fixtures pin the one `scripts/devnet.sh` makes with its defaults:

| Value | Fixture | Why |
|---|---|---|
| Chain id | 31337 | Anvil |
| Gate address | `0x0165878a594ca255338adfa4d48449f69242eb8f` | `Deploy.s.sol` sent by Anvil account 0 from nonce 0; the gate is its 7th create (nonce 6) |
| First withdrawal id | 1 | `SekishoGate` numbers withdrawals from 1 |
| Deposits | 1,000 mWETH and 2,500,000 mUSDC from Anvil account 3 | `Seed.s.sol` defaults |
| Operator | Anvil account 2 | `scripts/devnet.sh` roles |

Deposit times do not enter the features. Withdrawal times do, so a replay posts each withdrawal at its fixture timestamp. Start Anvil before `T0` to allow that: `ANVIL_TIMESTAMP=1796126400 scripts/devnet.sh`.

Three tests check the fixtures and fail if anything drifts:

- `contracts/test/integration/Scenarios.t.sol` (forge): deploys exactly as `devnet.sh` does, posts every withdrawal at its timestamp, and checks the gate address, the stored features and both request hashes against the JSON.
- `pipeline/tests/test_devnet.py` (pytest): runs `scripts/devnet.sh` itself, replays D1 and D2 on that Anvil, and compares the gate's `requestOf` and request file with `codec.py` byte for byte.
- `contracts/test/codec/PromptCodec.t.sol` (forge): the hashes of the primary withdrawals, from `CodecVectors.sol`.

The files are generated. Regenerate after a template change, a change to the deploy order or the seed amounts:

```sh
cd pipeline
uv run python -m sekisho.scenarios_gen
```

This also rewrites `contracts/test/codec/CodecVectors.sol`. A pytest fails if the files are stale.

## manifest.json

Proofs, token files, wrapped proofs and the commitment's public files are too large for git. They go in GitHub releases of this repository, and `manifest.json` records each one. It lists the 26 files of the M3 release [`m3-proofs-2026-12-04`](https://github.com/Lucid-Computing/sekisho/releases/tag/m3-proofs-2026-12-04): the six requests, proofs and token files, the configuration, the verifier key, the commitment ID, the collected tar and `SHA256SUMS`. It also lists the 26 files of the M4 release `m4-sepolia-2026-12-08`, prepared on 2026-12-08 but not published yet (its `release_url` values work only once the owner approves and publishes it): the six Sepolia requests, proofs and token files from the second GPU session, its collected tar `sekisho-gpu-20261207T163244Z.tar`, the wrapped D1 and D2 proofs (`.groth16`, kind `wrapped-proof`: the selector and encoded proof that `submitVerdict` takes), the `sekisho-wrap prove` output for each (`.wrapped.json`, kind `log`), the network request files for each (`.receipts.tar`, kind `log`) and `SHA256SUMS-m4-sepolia`. The M4 release reuses the M3 configuration, verifier key and commitment ID, so it does not list them again. Its names carry a `sepolia-` prefix so they do not clash with the M3 names; inside the collected tar the files are `proofs/D1.proof` and so on. See [S1-results](../docs/spikes/S1-results.md#real-wraps-sepolia-d1-and-d2). GitHub release assets have no folders, so the verifier key's `ivk/key.bin` and `ivk/leaf/0.bin` are named `ivk-key.bin` and `ivk-leaf-0.bin`. Each entry in `artifacts` has:

| Key | Value |
|---|---|
| `name` | file name as uploaded to the release, for example `D1.proof` |
| `kind` | `proof`, `token-file`, `request`, `config`, `ivk`, `commitment-id`, `wrapped-proof` or `log` |
| `sha256` | sha256 of the file, 64 lowercase hex digits |
| `size` | size in bytes, an integer |
| `release_url` | download URL of the file in the GitHub release |
| `verdict` | optional, on `request`, `proof`, `token-file` and `wrapped-proof` entries, and on `log` entries tied to one case: the gate's verdict, `CLEAN` or `SUSPICIOUS` (the token at P is FLAG for `SUSPICIOUS`). `FixturesBackend` refuses a `request`, `proof` or `wrapped-proof` entry whose verdict differs from the one inside its request |
| `made_by.command` | the exact command that made the file |
| `made_by.commit` | `{"sekisho": "<40 hex>", "flashprove": "<40 hex>"}`, plus `"sp1": "<version>"` for wrapped proofs and the logs of their wrap |
| `made_by.dirty` | `true` if the Sekisho working tree had uncommitted changes, `false` if not, `null` if unknown |
| `made_by.host` | the machine: owner or provider, machine name, GPU, CPU, host memory |
| `made_by.date` | UTC time in ISO 8601, for example `2026-12-04T10:00:00Z` |

`scripts/gpu/70_collect.sh` writes `manifest-entries.json` in this entry format: one entry per proof, its token file and its request, per public key file, per configuration file, and the commitment ID. Its `name` is the path inside the collected tar. When the release is prepared, set `name` to the uploaded file name (for the Sepolia set, `proofs/D1.proof` becomes `sepolia-D1.proof`), fill `release_url`, and copy the entries into `artifacts`.
