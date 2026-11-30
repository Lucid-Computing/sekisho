# Sekisho: technical specification

Status: draft v1, 30 November 2026. Companion to [PRD.md](PRD.md) and [ARCHITECTURE.md](ARCHITECTURE.md). Where this spec says "to confirm", the first milestone that touches it must confirm it with a test before building on it.

## 1. Conventions

- Solidity 0.8.28 or later, Foundry. Python 3.12 with `uv`. TypeScript with Vite, React, viem and wagmi. Rust for the zkVM guest.
- FlashProve is pinned at commit [`9e2bdd8`](https://github.com/anthropics/FlashProve/tree/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c) (0.16.0). Every reference to its behaviour below is to that commit.
- "Token" means a model token id (`uint32`) unless it says ERC-20.
- Times are block timestamps in seconds. Amounts are in the ERC-20's base units.
- Hashes are `keccak256` unless named.

## 2. Contracts

```
contracts/src/
  bridge/MockRollupBridge.sol     deposits, finalised withdrawals, payout only through the gate
  gate/SekishoGate.sol            state machine, features, verdicts, council actions
  gate/PromptCodec.sol            builds the request token sequence and its hash (library)
  gate/SekishoConfig.sol          pinned model, configuration, verifier; delayed updates
  verifier/IInferenceVerifier.sol one interface for every proof route
  verifier/MockVerifier.sol       tests and local demos only
  verifier/ZkVmVerifier.sol       route R1: zkVM Groth16 proof of the FlashProve verifier
  verifier/AttestedVerifier.sol   route R2: EIP-712 signature by a registered verifier service
  test/MockToken.sol              ERC-20 for the demo
```

### 2.1 `MockRollupBridge`

Stands in for the L1 side of a ZK rollup bridge. It does not verify rollup state: an operator role posts withdrawals as if the rollup had finalised them. That role is the attack surface in scenario D2 (a stolen or buggy operator key posts forged withdrawals).

```solidity
function deposit(address token, uint256 amount, address l2Recipient) external;
function finaliseWithdrawal(address token, uint256 amount, address l1Recipient, bytes32 l2TxHash)
    external onlyOperator returns (uint256 withdrawalId);
function payout(uint256 withdrawalId) external onlyGate;
```

`finaliseWithdrawal` calls `gate.queue(...)`; funds leave only through `payout`, which only the gate can call.

### 2.2 `SekishoGate`

#### Data

```solidity
struct Features {
    uint16 tokenIndex;      // index into a fixed token list (ETH = 0, USDC = 1, ...)
    uint32 amountBps;       // amount / bridge balance of that token before payout, in basis points
    uint32 outflow1hBps;    // payouts of that token queued in the last hour, incl. this one, / balance
    uint32 outflow24hBps;   // same over 24 hours
    uint16 count1h;         // withdrawals queued in the last hour, all tokens
    bool   newRecipient;    // first withdrawal to this L1 recipient
}

enum Status { None, Pending, Released, Locked, Cancelled }

struct Withdrawal {
    address token;
    uint256 amount;
    address recipient;
    uint64  queuedAt;
    uint64  unlockAt;       // 0 until locked
    Status  status;
    Verdict verdict;        // None, Clean, Suspicious
    Features features;
}
```

Features are computed in `queue` from contract state only. Nothing the operator supplies enters the prompt except the amount, token and recipient, which the bridge also uses to pay. Rolling outflow uses hourly buckets (24 buckets per token) so the cost per withdrawal is constant.

#### Parameters

| Name | Value | Note |
|---|---|---|
| `LOCK` | 7 days | Delay after SUSPICIOUS, and the slow path |
| `GRACE` | 1 hour (proposed) | Window in which a verdict is accepted |
| `CONFIG_DELAY` | 7 days | Delay before a council change to the model, configuration or verifier takes effect |

#### State machine

```
            queue
  None ─────────────▶ Pending
                        │  submitVerdict(CLEAN, proof) within GRACE  ──▶ Released (payout now)
                        │  submitVerdict(SUSPICIOUS, proof) within GRACE ──▶ Locked(unlockAt = now + LOCK)
                        │  escalate() after GRACE, anyone ──▶ Locked(unlockAt = queuedAt + LOCK)
  Locked ─────────────▶ finalize() after unlockAt, anyone ──▶ Released (payout)
  Locked ─────────────▶ council.cancel() ──▶ Cancelled (funds stay in the bridge)
  Locked ─────────────▶ council.releaseEarly() ──▶ Released (payout)
  Pending ────────────▶ council.cancel() ──▶ Cancelled
```

Safety properties (tested as invariants, later proved, see ROADMAP):

- **S1.** A withdrawal reaches Released only from: a CLEAN verdict accepted by the verifier, `finalize` at or after `unlockAt`, or a council release.
- **S2.** A SUSPICIOUS verdict always sets `unlockAt >= block.timestamp + LOCK`.
- **S3.** At most one verdict per withdrawal; no verdict after `GRACE`; no verdict once Locked, Released or Cancelled.
- **S4.** Total paid out per token never exceeds total deposited.
- **S5.** A configuration change cannot affect a verdict submitted before it takes effect.

#### Functions

```solidity
function queue(address token, uint256 amount, address recipient) external onlyBridge returns (uint256 id);
function submitVerdict(uint256 id, Verdict v, bytes calldata proof) external;   // anyone
function escalate(uint256 id) external;                                         // anyone, after GRACE
function finalize(uint256 id) external;                                         // anyone, after unlockAt
function cancel(uint256 id) external onlyCouncil;
function releaseEarly(uint256 id) external onlyCouncil;
function requestOf(uint256 id, Verdict v) external view returns (uint32[] memory tokens);  // for the pipeline and UI
function claimDigestOf(uint256 id, Verdict v) external view returns (bytes32);
```

`submitVerdict` is permissionless: the proof is the authority, not the sender. It computes `claimDigestOf(id, v)` and calls `config.verifier().verify(digest, proof)`. Any revert or `false` leaves state unchanged.

#### Events

`Queued(id, token, amount, recipient, features)`, `Verdict(id, v, route, digest)`, `Locked(id, unlockAt, reason)`, `Released(id, path)`, `Cancelled(id)`, `ConfigProposed(...)`, `ConfigApplied(...)`.

### 2.3 `PromptCodec`: the request is built on chain

FlashProve proves a statement about a request file: exactly T token ids (T = 1,024 at full size) holding prompt, reply and filler, and a range r:e of positions it checks ([verify a proof](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/guide/verify-a-proof.md)). Sekisho never tokenizes text. The codec places token ids directly, so the contract and the pipeline build the same sequence from the same withdrawal without a tokenizer on chain.

Layout A (default):

```
position  0 ............................. P-1 | P        P+1     | P+2 ............ T-1
          [ template prefix tokens ]          | verdict  end     | filler
          [ fields, one digit token each ]    |                  | [domain separator]
          [ template suffix tokens ]          |                  | [padding]
range r:e = P-1 : P+1
```

- **Template.** Fixed prefix and suffix token ids: chat template, instructions, few-shot examples, field labels. Generated once by the pipeline from the model's published tokenizer and chat template, stored in the contract as constant bytes, and checked by a conformance test.
- **Fields.** Each feature is written as fixed-width decimal digits, one digit token per digit (a table of the ten digit token ids). Widths: `tokenIndex` 2, `amountBps` 5, `outflow1hBps` 5, `outflow24hBps` 5, `count1h` 4, `newRecipient` 1. Fixed widths keep P constant. The token list name for `tokenIndex` is a template word chosen by index.
- **Verdict.** One token: `SUSPICIOUS_TOKEN` or `CLEAN_TOKEN` (two single-token words chosen in M2), then the model's end token.
- **Domain separator.** In the filler: `chainId`, gate address, withdrawal id, as digit tokens. It binds the request to one withdrawal on one deployment without changing what the model reads before the verdict (attention is causal).
- **Padding.** A fixed filler token up to T.

`requestHash(id, v) = keccak256(abi.encodePacked(uint32[T] tokens, uint32 r, uint32 e))`.

To confirm in M2:

1. That the proof's statement covers all T tokens, filler included: change one filler token, the FlashProve verifier must reject. If it does not, move the domain separator into the prompt (Layout B) and re-measure classification.
2. How the "next token" file (the token after the T tokens) enters the statement, and what value Sekisho writes there.
3. That the model, given digit tokens it would not produce itself (its tokenizer may group digits), still reads the fields correctly. Measured on the labelled set; S2's classifier would be trained on this exact encoding.

Gas: building 1,024 `uint32` values in memory and hashing 4 KB costs on the order of tens of thousands of gas (to measure in M1).

### 2.4 `SekishoConfig`

Holds, for the current epoch:

| Field | Type | Meaning |
|---|---|---|
| `modelId` | `bytes32` | FlashProve commitment ID (64 hex digits) |
| `configHash` | `bytes32` | `keccak256` of the three public configuration files (`policy.txt`, `KL.bin`, `layout.txt`), concatenated with their lengths |
| `policy` | `uint8` | 1 = exact match. Clipped gap is refused: FlashProve's soundness theorem is stated for exact match |
| `templateHash` | `bytes32` | Hash of the codec's template constants |
| `verifier` | `IInferenceVerifier` | Current route adapter |

Changes go through `propose` then `apply` after `CONFIG_DELAY`, council only. Why pin the configuration files as well as the ID: FlashProve's guide says to hold them as you hold the ID, since the soundness theorem is stated at given public files.

### 2.5 The claim

```
claimDigest = keccak256(abi.encode(
    keccak256("sekisho.claim.v1"),
    modelId,          // bytes32
    configHash,       // bytes32
    requestHash,      // bytes32, from PromptCodec, includes the verdict and the domain separator
    policy            // uint8, exact match
))
```

The gate computes the digest itself. A proof route's job is to convince the contract that the FlashProve verifier accepted exactly this claim. The proof bytes are never used as an identifier: FlashProve proofs are malleable (its known limits say some bytes of an honest proof can be altered and still accept). Replay is prevented by the gate's one-verdict rule and by the withdrawal id inside the request.

### 2.6 `IInferenceVerifier` and the routes

```solidity
interface IInferenceVerifier {
    /// True only if `proof` shows that the pinned FlashProve verifier accepted the claim `claimDigest`.
    function verify(bytes32 claimDigest, bytes calldata proof) external view returns (bool);
    /// Short label shown in events and the UI: "mock", "zkvm-groth16", "attested".
    function route() external view returns (bytes32);
}
```

| Adapter | `proof` contains | Check |
|---|---|---|
| `MockVerifier` | Nothing | Returns a value set in the test. Deploy script refuses it on any chain but Anvil |
| `ZkVmVerifier` (R1) | zkVM Groth16 proof | Calls the zkVM's on-chain verifier with the guest program key and public values `abi.encode(claimDigest)` |
| `AttestedVerifier` (R2) | EIP-712 signature over `claimDigest` | Recovers the signer and checks it is a registered verifier service |

**The R1 guest.** Inputs: the three configuration files, the public key directory (`key.bin`, the leaf file the proof names), the request file, the next-token file, the proof, the commitment ID. It runs the pinned FlashProve verifier, requires exit 0 with last line `YES` (exact match), then recomputes `requestHash` from the request file and `configHash` from the configuration files, and commits `claimDigest` as its only public value. The guest program key is pinned in `ZkVmVerifier` and changes only through `SekishoConfig`.

### 2.7 Direct verification is ruled out

| Quantity | Value | Source |
|---|---|---|
| FlashProve proof, Maverick | 18.78 MB on average | [performance](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/guide/performance.md) |
| C++ verifier time | about 21 s on one thread, up to 3.53 GB memory | same |
| Transaction gas cap | 16,777,216 | [EIP-7825](https://eips.ethereum.org/EIPS/eip-7825) |
| Calldata floor | 10 gas per zero byte, 40 per non-zero byte | [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623) |

18,780,000 bytes × 10 gas = 187.8 million gas in the best case for calldata alone: 11.2 times the cap. If most bytes are non-zero it approaches 751 million gas (40 gas per byte), about 45 times the cap. Spike S1 records this as R0, rejected.

## 3. Pipeline

```
pipeline/
  pyproject.toml
  sekisho/
    codec.py      PromptCodec mirror; differential-tested against the contract
    features.py   reads a Queued event and the gate's stored features
    watch.py      subscribes to Queued events, enqueues jobs
    prove.py      writes the request and next-token files, calls the prover, runs cp_verify locally
    route.py      R1: runs the zkVM host on the verified proof; R2: asks the attester to sign
    submit.py     sends submitVerdict and waits for the receipt
    fixtures.py   replay mode: serves precomputed proofs for the scripted scenarios
    cli.py        `sekisho run`, `sekisho replay D1`, `sekisho prove --withdrawal N`
  tests/
```

Rules:

- **Read features from the chain, never recompute them.** The pipeline reads the gate's stored `Features` and calls `requestOf(id, v)` to cross-check its own codec output byte for byte before proving.
- **Verify before wrapping.** Every proof runs through the pinned `cp_verify` locally (exact match, exit 0, last line `YES`) before any wrapper or attester sees it.
- **Both verdict candidates.** The model's output decides the verdict; the pipeline never chooses it. It proves the request with the token the model produced. If the model's reply is neither verdict token followed by the end token, the job fails and the withdrawal takes the slow path.
- **Prover backends.** `local` (FlashProve `cp_prove` on an H100 host), `gateway` (a FlashProve proving gateway such as [Akashi](https://github.com/Lucid-Computing/akashi)), `fixtures` (replay). Chosen by config.

## 4. Wrapper

```
wrapper/
  guest/   the zkVM program (Rust), runs the pinned FlashProve verifier and commits claimDigest
  host/    builds inputs, proves, outputs the Groth16 proof for ZkVmVerifier
```

Which zkVM (SP1 or RISC Zero), and whether the guest runs the C++ verifier compiled for RISC-V or a port, is spike S1's output. The [WebAssembly build of the FlashProve verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) shows the verifier compiles outside its native toolchain; [the Bend port](https://github.com/AbdelStark/flashprove-bend-verifier) is a second independent implementation useful as a cross-check.

## 5. Web app

```
app/   Vite, React, TypeScript, viem, wagmi
  Bridge     deposit, request a withdrawal (devnet: as operator, to stage D1 and D2)
  Monitor    live feed of withdrawals: features, status, verdict, route, timers, gas
  Council    locked withdrawals, cancel, release early, pending config changes
  Inspector  one withdrawal: decoded prompt (template text with fields filled), request hash,
             claim digest, model ID, verifier route, verification transaction, what the proof shows and not
  Scenarios  buttons that run D1 to D4 against the devnet
```

The Inspector renders the token sequence back to text with the published tokenizer, so a reader sees exactly what the model saw. It shows the route label prominently; "attested" is never displayed as "verified by proof".

## 6. Fixtures

```
fixtures/
  manifest.json     each artifact: name, sha256, size, release URL, how it was made (command, commit, host)
  scenarios/D1.json withdrawal inputs, expected features, expected request hash for each verdict
  template/         template token ids and their decoded text
```

Proofs (about 19 MB each) and wrapped proofs live in GitHub releases of this repository, never in git.

## 7. Tests

| Layer | Test |
|---|---|
| Contracts | Unit tests per function and state transition; invariant tests for S1 to S5 (Foundry invariant runner, handler with bridge, gate, council and a mock verifier) |
| Bindings (negative controls) | A valid proof is refused when any of these differ: model ID, config hash, policy, withdrawal id, chain id, gate address, verdict token, one field digit, one template token. Also: replay on a second withdrawal, verdict after GRACE, verdict on a Locked withdrawal |
| Codec | Differential: Solidity `requestOf` equals Python `codec.py` for 10,000 random feature sets; decoded text matches the template |
| Proof | `cp_verify` accepts the D1 and D2 fixtures; rejects a filler change (section 2.3, item 1) |
| Route | R1: the guest's `claimDigest` equals the contract's for D1 and D2; gas of `submitVerdict` recorded in a gas snapshot |
| End to end | D1 to D4 on Anvil from the CLI, then from the app (Playwright) |

## 8. Deployment

```
contracts/script/Deploy.s.sol   bridge, gate, config, chosen verifier adapter, mock tokens
scripts/devnet.sh               anvil + deploy + seed deposits + pipeline in fixtures mode + app
scripts/testnet.sh              deploy to Sepolia with a deployer key from the environment; writes deployments/<chain>.json
```

- Local: `anvil` with the timestamp controlled by the scenario scripts (the 7-day lock is skipped with `evm_increaseTime`).
- Testnet: Sepolia by default (open question in the PRD). Contracts verified on the explorer. The deploy script refuses `MockVerifier` and an empty council.
- Secrets come from the environment only; no key is ever written to the repository.

## 9. Binding checklist

Every item has a negative control in section 7.

| What | Bound by |
|---|---|
| The model | `modelId` in config, inside `claimDigest`; the FlashProve verifier checks the proof against it |
| Its public configuration | `configHash` in config, recomputed in the guest or by the attester |
| Acceptance policy | `policy = exact match` in the digest; the guest requires the exact-match `YES` |
| The prompt | `requestHash` built on chain from stored features |
| The withdrawal | Domain separator (chain id, gate, withdrawal id) inside the request |
| The verdict | Verdict token inside the request; the gate maps it to CLEAN or SUSPICIOUS |
| One verdict only | Gate status check |
| The proof route | Adapter in config; route label in the `Verdict` event |
