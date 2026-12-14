# Sekisho: technical specification

Status: draft v4, 4 December 2026. Companion to [PRD.md](PRD.md) and [ARCHITECTURE.md](ARCHITECTURE.md). Where this spec says "to confirm", confirm it with a test before building on it. M1 results are in [spikes/M1-results.md](spikes/M1-results.md).

## 1. Conventions

- Solidity 0.8.28 or later, Foundry. Python 3.12 with `uv`. TypeScript with Vite, React, viem and wagmi. SP1 (64-bit RISC-V guest) for the zkVM wrap, with a Rust host.
- FlashProve is pinned at commit [`9e2bdd8`](https://github.com/anthropics/FlashProve/tree/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c) (0.16.0). Every reference to its behaviour below is to that commit.
- "Token" means a model token id (`uint32`) unless it says ERC-20.
- Times are block timestamps in seconds. Amounts are in the ERC-20's base units.
- Hashes are `keccak256` unless named.
- CLEAN and SUSPICIOUS name the two verdicts (`Verdict.Clean`, `Verdict.Suspicious`). The words the model answers in the prompt are CLEAN and FLAG ([§ 2.3](#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain)).

## 2. Contracts

```
contracts/src/
  bridge/MockRollupBridge.sol     deposits, finalised withdrawals, payout only through the gate
  gate/SekishoGate.sol            state machine, features, verdicts, council actions
  gate/SekishoTypes.sol           Features, Status, Verdict, shared by the gate and the codec
  gate/IPromptCodec.sol           interface for on-chain request token encoding
  gate/PromptCodec.sol            immutable codec contract building request tokens and hash
  gate/PromptTemplate.sol         the template's token ids, generated from fixtures/template/template.json
  gate/SekishoConfig.sol          append-only config epochs; delayed council updates
  verifier/IInferenceVerifier.sol the interface the gate calls
  verifier/MockVerifier.sol       tests and local demos only
  verifier/ZkVmVerifier.sol       SP1 Groth16 proof that the FlashProve verifier accepted the claim (M4)
  test/MockToken.sol              ERC-20 for the demo (mock WETH, mock USDC)
```

### 2.1 `MockRollupBridge`

Stands in for the L1 side of a ZK rollup bridge. It handles ERC-20 tokens only (mock WETH and mock USDC); native ETH is out of scope to keep the contract small and avoid `msg.value` and reentrancy surface for future Verity verification. The bridge does not verify rollup state: an operator role posts withdrawals as if the rollup had finalised them. That role is the attack surface in scenario D2 (a stolen or buggy operator key posts forged withdrawals).

```solidity
function deposit(address token, uint256 amount, address l2Recipient) external;
function finaliseWithdrawal(address token, uint256 amount, address l1Recipient, bytes32 l2TxHash)
    external onlyOperator returns (uint256 withdrawalId);
function payout(uint256 withdrawalId) external onlyGate;
```

- The constructor takes the operator, the gate's address and the registered token list (at most 100 tokens, no duplicates). The list's order is the codec's `tokenIndex`. The gate is deployed after the bridge, so the deploy script passes the gate's predicted address.
- `deposit` checks that `token` is registered and `amount > 0`, transfers ERC-20 tokens via `transferFrom`, and increments `totalDeposited[token]`.
- `finaliseWithdrawal` checks that `token` is registered, `amount > 0`, and `l1Recipient != address(0)`, then calls `gate.queue(...)`.
- Funds leave only through `payout`, which only the gate can call. `payout` reverts if the bridge's balance is short, or if the payout would take `totalPaidOut[token]` above `totalDeposited[token]`. So S4 holds even if someone sends tokens to the bridge directly. Then it increments `totalPaidOut[token]` and transfers `amount` to `l1Recipient`.
- Events: `Deposited`, `WithdrawalFinalised`, `PaidOut`.

### 2.2 `SekishoGate`

#### Data

```solidity
struct Features {
    uint16 tokenIndex;      // index into a fixed registered token list (mock WETH = 0, USDC = 1, ...)
    uint32 amountBps;       // min(amount * 10_000 / bridgeBalance, 99_999); 99_999 if balance == 0
    uint32 outflow1hBps;    // current clock-hour queued outflow of token / bridgeBalance, clamped to 99_999
    uint32 outflow24hBps;   // last 24 clock-hours queued outflow of token / bridgeBalance, clamped to 99_999
    uint16 count1h;         // withdrawals queued in the current clock hour across all tokens, clamped to 9_999
    bool   newRecipient;    // true on the first withdrawal to this L1 recipient
}

enum Status { None, Pending, Released, Locked, Cancelled }
enum Verdict { None, Clean, Suspicious }

struct Withdrawal {
    address token;
    uint256 amount;
    address recipient;
    uint64  queuedAt;
    uint64  unlockAt;       // 0 until locked
    uint64  configEpoch;    // SekishoConfig epoch snapshotted at queue time
    Status  status;
    Verdict verdict;
    Features features;
}
```

Features are computed in `queue` from contract state only. Nothing the operator supplies enters the prompt except the amount, token and recipient, which the bridge also uses to pay. Withdrawal ids start at 1; status `None` means "no such withdrawal".

- **Balance and clamping:** `bridgeBalance` is `IERC20(token).balanceOf(address(bridge))` at queue time. Basis-point ratios use `min((value * 10_000) / bridgeBalance, 99_999)` when `bridgeBalance > 0`, and `99_999` when `bridgeBalance == 0`. Clamping guarantees every ratio fits its 5-digit codec field even during burst drains exceeding 100% of current balance. `count1h` clamps at `9_999` (4-digit field).
- **Rolling hourly buckets:** Outflows use 24 buckets per token indexed by `hourId % 24`, where `hourId = uint64(block.timestamp / 3600)`. Each bucket stores `(uint64 hourId, uint192 amount)` in one slot; the amount saturates at `type(uint192).max` instead of overflowing. A bucket with `bucket.hourId != expectedHourId` is treated as zero on read and overwritten on write. `outflow1hBps` reads the current `hourId` bucket (including the queued withdrawal); `outflow24hBps` sums all 24 buckets whose `bucket.hourId + 24 > currentHourId`. `count1h` uses a global `(uint64 hourId, uint16 count)` bucket across all tokens.
- **Recipient tracking:** `seenRecipient[recipient]` starts `false`. `queue` records `newRecipient = !seenRecipient[recipient]` and then sets `seenRecipient[recipient] = true`.
- **Config epoch snapshot:** `queue` stores `configEpoch = config.currentEpoch()`. All later calls for that withdrawal (`requestOf`, `claimDigestOf`, `submitVerdict`) read `config.epoch(w.configEpoch)`.
- **Fast-path cap:** the gate keeps a second set of 24 hourly buckets per token, same layout as the outflow buckets, that counts amounts released through the fast path. On an accepted CLEAN verdict it computes `fastOut24h` (the live buckets plus this withdrawal's amount) and `bridgeBalance` (the bridge's balance of the token just before the payout). The withdrawal is released only if `fastOut24h * 10_000 <= bridgeBalance * FAST_CAP_BPS`. Otherwise it is locked with reason `cap` and takes the slow path. The cap is a total over the window, not a per-withdrawal limit, so splitting a drain does not get around it. It does not depend on the model: a wrong CLEAN verdict can release at most the cap.

#### Parameters

All parameters are constructor immutables and must be non-zero. `LOCK`, `GRACE` and `FAST_CAP_BPS` belong to the gate; `CONFIG_DELAY` belongs to `SekishoConfig`. Production defaults:

| Name | Default | Note |
|---|---|---|
| `LOCK` | 7 days | Delay after SUSPICIOUS, and the slow path. Must be above `GRACE`; at most 3,650 days |
| `GRACE` | 1 hour | Window in which a verdict is accepted. At most 3,650 days |
| `CONFIG_DELAY` | 7 days | Delay before a council change to model, config, codec or verifier takes effect |
| `FAST_CAP_BPS` | 500 (5%) | Share of the bridge's balance of a token that can leave through the fast path per 24 clock-hours. At most 10,000 |

Why `LOCK > GRACE`: both slow-path locks set `unlockAt = queuedAt + LOCK`, and a `cap` lock happens at or before `queuedAt + GRACE`. With `LOCK <= GRACE`, an over-cap CLEAN verdict could be finalised in the same block. The gate constructor refuses it (`LockNotAboveGrace`), and so does the deploy script.

The gate constructor also refuses:

- a zero bridge, config or council address;
- a bridge whose `gate()` is not this gate (`BridgeMismatch`);
- a bridge with a registered token that the epoch-0 codec cannot name (`CodecCannotEncodeToken`). It trial-encodes one request per token index. `PromptCodec` names 2 tokens.

The gate copies the council from `SekishoConfig` at deployment.

#### State machine

```
            queue
  None ─────────────▶ Pending
                        │  submitVerdict(Clean, proof) while now <= queuedAt + GRACE, under the cap ──▶ Released (payout now)
                        │  submitVerdict(Clean, proof) while now <= queuedAt + GRACE, over the cap ──▶ Locked(unlockAt = queuedAt + LOCK)
                        │  submitVerdict(Suspicious, proof) while now <= queuedAt + GRACE ──▶ Locked(unlockAt = now + LOCK)
                        │  escalate() when now > queuedAt + GRACE, anyone ──▶ Locked(unlockAt = queuedAt + LOCK)
  Locked ─────────────▶ finalize() when now >= unlockAt, anyone ──▶ Released (payout)
  Locked ─────────────▶ council.cancel() ──▶ Cancelled (funds stay in the bridge)
  Locked ─────────────▶ council.releaseEarly() ──▶ Released (payout)
  Pending ────────────▶ council.cancel() ──▶ Cancelled
```

`submitVerdict` rejects `Verdict.None`. `releaseEarly` is allowed only from `Locked`.

Safety properties (tested as invariants, later proved, see ROADMAP):

- **S1.** A withdrawal reaches Released only from: a CLEAN verdict accepted by the verifier and within the fast-path cap, `finalize` at or after `unlockAt`, or a council release.
- **S2.** A SUSPICIOUS verdict always sets `unlockAt >= block.timestamp + LOCK`.
- **S3.** At most one verdict per withdrawal; no verdict after `GRACE`; no verdict once Locked, Released or Cancelled.
- **S4.** Total paid out per token never exceeds total deposited.
- **S5.** A configuration change cannot affect any withdrawal queued before the change took effect.
- **S6.** At every fast-path release, the token's fast-path outflow over the last 24 clock-hours, this release included, is at most `FAST_CAP_BPS` of the bridge's balance of that token just before the payout.

#### Functions

```solidity
function queue(address token, uint256 amount, address recipient) external onlyBridge returns (uint256 id);
function submitVerdict(uint256 id, Verdict v, bytes calldata proof) external;   // anyone
function escalate(uint256 id) external;                                         // anyone, after GRACE
function finalize(uint256 id) external;                                         // anyone, after unlockAt
function cancel(uint256 id) external onlyCouncil;
function releaseEarly(uint256 id) external onlyCouncil;
function requestOf(uint256 id, Verdict v) external view returns (uint32[] memory tokens);  // for the pipeline and UI
function requestHashOf(uint256 id, Verdict v) external view returns (bytes32);
function claimDigestOf(uint256 id, Verdict v) external view returns (bytes32);
```

Other views: `getWithdrawal`, `featuresOf`, `statusOf`, `withdrawalCount`, `outflow24h(token)`, `fastOutflow24h(token)`, `seenRecipient(recipient)`.

`submitVerdict` is permissionless: the proof is the authority, not the sender. It loads `epoch = config.epoch(w.configEpoch)`, checks again that `epoch.codec.templateHash()` equals `epoch.templateHash` (`TemplateMismatch`), computes the claim digest against that epoch, and calls `epoch.verifier.verify(digest, proof)`. A `false` reverts with `ProofRejected`, so any refusal leaves state unchanged. `claimDigestOf` makes the same template check and refuses `Verdict.None`.

#### Events

The gate emits `Queued(id, token, amount, recipient, configEpoch, features)`, `Verdict(id, v, route, digest)`, `Locked(id, unlockAt, reason)`, `Released(id, path)` and `Cancelled(id)`. The event `Verdict` shares its name with the enum, so the gate's Solidity imports the enum as `VerdictKind`; the ABI type stays `uint8`.

`reason` and `path` are `bytes32` labels. Lock reasons: `suspicious`, `cap`, `timeout`. Release paths: `fast`, `timelock`, `council`.

`SekishoConfig` emits the config events: `ConfigProposed(epochIndex, activatesAt, config)`, `ConfigCancelled(epochIndex)` and `ConfigApplied(epochIndex, config)`, the last also for epoch 0 at construction.

### 2.3 `IPromptCodec` and `PromptCodec`: the request is built on chain

FlashProve proves a statement about a request file: exactly T token ids (T = 1,024 at full size) holding prompt, reply and filler, and a range r:e of positions it checks ([verify a proof](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/guide/verify-a-proof.md)). Sekisho never tokenizes text on chain. Instead, `PromptCodec` is an immutable contract implementing `IPromptCodec` that places token ids directly. Because `SekishoConfig` pins the `IPromptCodec` address per epoch, future model or tokenizer changes can deploy a new codec without proxies.

```solidity
interface IPromptCodec {
    function requestTokens(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (uint32[] memory tokens, uint32 r, uint32 e);

    function requestHash(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (bytes32);

    function templateHash() external view returns (bytes32);
}
```

Layout A (default):

```
position  0 ............................. P-1 | P        P+1     | P+2 ............ T-1
          [ template prefix tokens ]          | verdict  end     | filler
          [ fields, one digit token each ]    |                  | [domain separator: 80 tokens]
          [ template suffix tokens ]          |                  | [padding]
range r:e = P-1 : P+1
```

- **Template.** Fixed prefix and suffix token ids: chat template, system instructions, four few-shot examples, field labels. Generated by `pipeline/sekisho/template_gen.py` from the model's tokenizer and chat template, embedded as constants in `PromptCodec` (`PromptTemplate.sol`), and checked by a conformance test. The tokenizer is pinned: `unsloth/Llama-4-Maverick-17B-128E-Instruct` at revision `86c5ecb6f2fbddf604c60120125fb202e09f2556`, whose `tokenizer.json` has the sha256 FlashProve publishes (`172c9eb4beafc72601690da3ccfcede5c2e6806a8d5ec1fca33e22acea8023a4`). All ids are in [`fixtures/template/template.json`](../fixtures/template/template.json).
- **Status.** Frozen on 2026-12-04, in the change that recorded M1 check 5 (scoring on the integer model) as passed ([M1-results](spikes/M1-results.md)). `templateHash` is `0xd258a22fcba381d0d0f1df11368739e0e31e73447e95e5232f9839d236464d99`.
- **Fields.** Each feature is written as fixed-width zero-padded decimal digits, one digit token per digit. Widths: `tokenIndex` 2, `amountBps` 5, `outflow1hBps` 5, `outflow24hBps` 5, `count1h` 4, `newRecipient` 1. Fixed widths keep P constant. The token's name is a fixed-width template word chosen by `tokenIndex`: ` WETH` or ` USDC`, 2 tokens each. The codec refuses a `tokenIndex` with no name (`UnknownTokenIndex`) and a value wider than its field (`FieldTooWide`).
- **Verdict.** One token at P: CLEAN (199905) for `Verdict.Clean`, FLAG (72986) for `Verdict.Suspicious`. The word SUSPICIOUS is not used in the prompt: the pinned tokenizer splits it into 4 tokens (63, 2564, 116728, 79884). The gate's enum and the UI label stay "Suspicious". Anything that reads the model's reply takes the words from `verdict_words` in `template.json`. Then the end token `<|eot|>` (200008) at P+1.
- **Domain separator (80 tokens fixed width).** Placed in the filler (Layout A) or inside the prompt (Layout B):
  - `chainId`: 20 zero-padded decimal digit tokens (the codec refuses values of 10^20 and above).
  - `gate` address: 40 lowercase hex character tokens, no `0x` prefix.
  - `withdrawalId`: 20 zero-padded decimal digit tokens.
  In Layout A, placing this in the filler binds the request to one withdrawal on one deployment without changing what the model reads before the verdict (attention is causal).
- **Digit and hex ids.** Digits 0 to 9 are ids 28 to 37. Hex `a` to `f` are ids 77 to 82. All are single tokens with no leading space.
- **Padding.** Token 0 up to T. FlashProve's own tools pad with token 0, and its range checks on real weights ran on windows padded with 0.
- **Token range.** Every token, the token file included, must be below the model's vocabulary size V, or `cp_verify` refuses with `token-range`. V is 202048 at Maverick shape (FlashProve's `full-size` example `policy.txt`); our own `policy.txt` fixes it. The largest id the codec writes is 200008.

The frozen layout, at T = 1024:

| Item | Positions |
|---|---|
| Prompt | 0 to 678 (P = 679) |
| Verdict | 679 |
| End token | 680 |
| Range r:e | 678 : 680 |
| `chainId` | 681 to 700 |
| `gate` | 701 to 740 |
| `withdrawalId` | 741 to 760 |
| Padding (token 0) | 761 to 1023 |

Fields start at: token name 608, `tokenIndex` 613, `amountBps` 621, `outflow1hBps` 636, `outflow24hBps` 651, `count1h` 663, `newRecipient` 673.

`templateHash` is keccak256 of a canonical encoding of the whole template: layout numbers, verdict, end and filler ids, digit and hex tables, token names, field positions and the prompt ids. The encoding is defined in [`fixtures/template/README.md`](../fixtures/template/README.md#templatehash). `PromptCodec` computes it in its constructor from its constants, and `codec.py` computes the same bytes.

`requestHash(id, v) = keccak256(requestFile)`, where `requestFile` is the exact bytes of FlashProve's request file: the T token ids, then r, then e, each a 32-bit little-endian word (4 × (T + 2) = 4,104 bytes at full size; [the format](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/verifier/docs/output.md#the-request-file-and-the-token-file)). The guest hashes the same bytes it hands to the verifier, so no re-encoding sits between the two. (`abi.encodePacked` of a `uint32[]` would pad each element to 32 bytes, so it is not used.) `PromptCodec.requestFile(...)` returns these bytes.

The token file holds y = 0 as four zero bytes. With r:e = P-1 : P+1, e is less than T, and `cp_verify` refuses any other y (`NO: statement-range`; [the request and the token file](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/docs/verifying.md#the-request-and-the-token-file)). e is inside the request file, so `requestHash` pins e < T and with it y = 0. `requestHash` does not commit to y. The wrapper host writes the token file as four zero bytes; the aggregation guest takes no token file as input and refuses unless the stages bound exactly four zero bytes and `cp_verify` reported `y=no` (§ 2.6, check A10).

The layout rests on three conditions, A to C. M1 tested them, and all three hold (results in [M1-results](spikes/M1-results.md)): A is M1 check 2, B is M1 check 3, C is M1 check 5.

- **A. The proof binds all T tokens, filler included.** Confirmed on the only stored proof with e < T, FlashProve's `accepted-proof-clipped-gap` (T = 64): every changed filler token is refused. The binding comes from the request tree hash, which holds all T tokens, r and e under any policy. The stored exact-match examples have e = T and no filler, so we ran the full-size check on our six M3 proofs (one H200, 4 December 2026, FlashProve `9e2bdd8`). A changed filler token at P+2 (domain separator) and at T-1 (padding) were refused with `NO: proof-refused` on every proof ([M1-results](spikes/M1-results.md#check-2-the-proof-binds-every-token)).
- **B. The token file.** Confirmed, as described above.
- **C. Scoring.** Passed on 4 December 2026. Maverick's tokenizer groups up to three digits into one token, so one digit token per digit is a form the model would not produce itself. M1 check 5 scored the six demo rows on the integer model: D1 gave CLEAN, and D2 and D2-w1 to D2-w4 gave FLAG, each followed by `<|eot|>`. That is 6 of 6 at pass mark 0.9 (one H200, FlashProve `9e2bdd8`; [M1-results](spikes/M1-results.md#check-5-scoring)). By owner decision the 100 synthetic rows were not scored. The check uses the [pass criterion](../fixtures/score-set/README.md#pass-criterion-for-m1-check-5), and `50_prove.sh` refuses to prove until it has passed. Any future template change must pass check 5 again before it is frozen.

One caveat on filler (FlashProve limits row E9.1): FlashProve checks its range conditions at all T positions, so a filler token could in principle leave a request with no proof; it cannot change the verdict, and the withdrawal then takes the slow path.

Gas, measured 4 December 2026 on an Apple M3 Max (macOS 15), forge 1.8.6, solc 0.8.28 with 200 optimizer runs, working tree on commit `346898e`: `requestHash` costs 19,113 gas (forge gas report median) and 24,522 gas measured around the external call in `test_GasRequestHash`. `requestTokens`, which returns 1,024 words, costs 297,932 (median) and 464,759. The verdict path calls only `requestHash`.

### 2.4 `SekishoConfig`

Stores append-only immutable `ConfigEpoch` structs indexed by `uint64 epoch` (starting at epoch 0 from the constructor). Each epoch holds:

| Field | Type | Meaning |
|---|---|---|
| `modelId` | `bytes32` | FlashProve commitment ID (64 hex digits). See below |
| `configHash` | `bytes32` | `keccak256` of the three public configuration files. Encoding below |
| `policy` | `uint8` | Must be `1` (exact match). Clipped gap is refused: FlashProve's soundness theorem is stated for exact match |
| `codec` | `IPromptCodec` | Immutable prompt codec contract for this epoch |
| `templateHash` | `bytes32` | Must equal `codec.templateHash()` when proposed and applied |
| `verifier` | `IInferenceVerifier` | Verifier adapter for this epoch |

Updates follow a delayed two-step flow: the council calls `proposeConfig(...)`, setting `activatesAt = block.timestamp + CONFIG_DELAY` (at most one pending proposal at a time; the council can cancel it with `cancelProposal()`). Once `block.timestamp >= activatesAt`, anyone can call `applyConfig()`, which appends a new immutable epoch and increments `currentEpoch`. Previous epochs remain readable forever so withdrawals queued under an earlier epoch keep their exact `claimDigest` and verifier. Pinning the three configuration files alongside `modelId` follows FlashProve's guide, since its soundness theorem is stated at given public files.

Every epoch, epoch 0 included, must have policy 1, a non-zero `modelId`, `configHash` and `templateHash`, and a codec and verifier with code. `applyConfig` checks the template hash again.

**`modelId`.** It is the commitment ID FlashProve publishes for the public Maverick 4-bit files (`examples/maverick/expected.txt`): `c7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46`. FlashProve made it with `-public-weights` and its published seed file, so the same public inputs give the same ID, and anyone can rebuild it. The procedure and what "rebuild" means are in [COMMITMENT.md](COMMITMENT.md). Our M3 run rebuilt the same ID on one H200 on 4 December 2026, and `claim.py` gives `configHash` `0x11892b6a01455f55b89df1d5bf327d7560faca10530fbbb393b6841332f24224` on its three configuration files ([COMMITMENT.md](COMMITMENT.md#our-run)). On Anvil the deploy script still defaults to labelled placeholders for both. Set `MODEL_ID=0xc7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46` and `CONFIG_HASH=0x11892b6a01455f55b89df1d5bf327d7560faca10530fbbb393b6841332f24224` to deploy with the real commitment; the M4 wraps need it.

**Byte order of `modelId`.** The 32 bytes are the 64 hex digits of the commitment ID read left to right: the first two digits are byte 0. `cp_verify` prints the ID as eight 32-bit words, each as `%08x`, so this is the order it prints. `cp_verify` reads capital hex letters as small ones, and so do `claim.py` and the guest.

**`configHash`.** keccak256 over, for `policy.txt`, `KL.bin` and `layout.txt` in that order, the file's length as a `uint64` big-endian (8 bytes) followed by the file's bytes:

```solidity
configHash = keccak256(abi.encodePacked(
    uint64(policyTxt.length), policyTxt,
    uint64(klBin.length), klBin,
    uint64(layoutTxt.length), layoutTxt
));
```

The length prefixes keep two different file sets from giving the same byte string. The aggregation guest computes it from the bytes the stages opened (§ 2.6). `pipeline/sekisho/claim.py` and `wrapper/core/src/claim.rs` implement both encodings and share a fixed test vector.

**Token names across epochs.** The gate constructor checks that the epoch-0 codec names every registered token. Nothing checks this on chain for later epochs, because `SekishoConfig` does not know the bridge. A council proposing a new codec must make sure it names every registered token; otherwise withdrawals of that token can get no verdict and take the slow path.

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

`abi.encode` gives five 32-byte words; `policy` is the last, padded to 32 bytes. Three implementations compute this digest: the gate's `claimDigestOf`, `pipeline/sekisho/claim.py` (also a command: `python -m sekisho.claim digest --config DIR --request FILE --id HEX`) and the aggregation guest (`wrapper/core/src/claim.rs`). `pipeline/tests/test_claim.py` checks `claim.py` against `claimDigestOf` on a simulated deployment (`contracts/test/claim/ClaimVector.s.sol`), for two config hashes and both verdicts.

The gate computes the digest itself. A proof route's job is to convince the contract that the FlashProve verifier accepted exactly this claim. The proof bytes are never used as an identifier: FlashProve proofs are malleable (its known limits say some bytes of an honest proof can be altered and still accept). Replay is prevented by the gate's one-verdict rule and by the withdrawal id inside the request.

### 2.6 `IInferenceVerifier` and the proof route

```solidity
interface IInferenceVerifier {
    /// True only if `proof` shows that the pinned FlashProve verifier accepted the claim `claimDigest`.
    function verify(bytes32 claimDigest, bytes calldata proof) external view returns (bool);
    /// Short label shown in events and the UI: "mock", "sp1-groth16".
    function route() external view returns (bytes32);
}
```

| Adapter | `proof` contains | Check |
|---|---|---|
| `MockVerifier` | Nothing | Returns a value set in the test. Its constructor and the deploy script both refuse any chain but Anvil (31337) |
| `ZkVmVerifier` | SP1 Groth16 proof: the 4-byte verifier selector, then the encoded proof (356 bytes for circuit v6.1.0) | Calls `SP1_VERIFIER.verifyProof(PROGRAM_VKEY, abi.encode(claimDigest), proof)`. Both values are immutable and non-zero |

There is one proof route. The FlashProve verifier runs as an SP1 guest, and the gate checks SP1's Groth16 proof of that run. There is no attested or signer-based adapter: a signature that "the proof was checked" would put back the trust the showcase removes. See [S1](spikes/S1-onchain-verifier-route.md).

**`ZkVmVerifier`.** It wraps the call in try/catch and returns false when the SP1 verifier reverts for any reason: a wrong program key, other public values, a changed proof byte, a proof for another circuit version (wrong selector), a short proof, or running out of gas. The gate turns false into `ProofRejected`. Two edge cases:

- If `SP1_VERIFIER` has no code, the call reverts in `ZkVmVerifier` itself (Solidity checks for code before the call, outside the try). The gate's state is unchanged either way. The deploy script checks the address has code.

`ZkVmVerifier` pins whatever key and SP1 verifier it is given; it cannot tell a test program from the real one. The deploy script refuses, outside Anvil: SP1's own `SP1MockVerifier` (it accepts an empty proof for any claim), an `SP1_VERIFIER` whose `VERIFIER_HASH()` is not v6.1.0's (`0x4388a21c...e696`) unless it is a gateway with an unfrozen route to such a verifier, the tiny test guest's program key (it commits any digest it is given), the TEST build's key, and any program key other than the production aggregation guest's. A contract can claim any `VERIFIER_HASH`, so these checks catch mistakes, not a hostile deployer.
- A changed proof byte can put a point off the curve. A failing BN254 precompile uses all the gas it was given. The 1/64 kept back by the call is enough to return false, but such a refusal costs most of the transaction's gas limit.

`SP1_VERIFIER` is SP1's Groth16 verifier for one circuit version (v6.1.0 from `succinctlabs/sp1-contracts` v6.1.1, `src/v6.1.0/SP1VerifierGroth16.sol`), deployed by `Deploy.s.sol` on Anvil and in each Sepolia demo stack (§ 8). On Sepolia it can be SP1's `SP1VerifierGateway` instead; the demo stacks do not use it. The gateway's owner can add and freeze routes, so using it adds trust in that owner; the README must say so if we use it.

**The guest.** Two SP1 programs, and only the second has its key on chain.

- **Stage guest `cpv.elf`.** ethorhil's build of the pinned C++ `cp_verify` for SP1's RV64IM target, with their reviewed 89-line patch, reused unchanged. Built in linux/amd64 it is byte-identical to theirs (sha256 `b61e2472...d30a`, M1 check 6); the host refuses any other stage ELF. It runs one `cp_verify` call as four SP1 runs: the key, leaf and request stages, then a parent run that combines their journals with upstream's own code. Each run commits a journal: mode, exit status, build word, argv, the size and SHA-256 of every file it opened, and its output.
- **Aggregation guest `sekisho-agg.elf`** (`wrapper/guest`, Rust). Inputs: the four journals, the request file, `policy.txt`, `KL.bin`, `layout.txt` and the 32-byte `modelId`. It verifies the four stage proofs against the pinned `cpv.elf` key (A1); requires the expected modes and statuses, the pinned build word, exactly the canonical argv `cfg ivk example.req example.y example.proof -id <ID> -j 1 -show-stages`, the same files across the stages and exactly the eight files the call opens (A2 to A6); requires FlashProve's acceptance rule: no `TEST BUILD:` line, last line `YES`, the `result-v1` line second-to-last with `status=0 claim=exact-match policy=exact-match sh=8 sT=4 F=24 bits=128 record=1`, and the `commitment:` line with its record clause and the same count of rounds (A6, A7); requires the `modelId` input, the `-id` argument and the reported ID to agree (A8); checks the request and configuration bytes against the SHA-256 the stages bound and T, r, e against the reported values (A9, A11); requires e < T, a four-zero-byte token file and `y=no` (A10); then computes `requestHash`, `configHash` and `claimDigest` from those bytes and commits the digest as its only public value (A12). Any failure panics, so nothing is committed and nothing can be proved. The full table is in [wrapper/README.md](../wrapper/README.md#the-trust-argument).

The canonical argv has no `-no-proof-of-work`, so proof of work counted by the configuration is accepted, as in every FlashProve example configuration (its acceptance rule, point 6). That is the current rule; tightening it is the owner's call.

A test-only build of the aggregation guest (cargo feature `allow-full-reply`) also accepts e = T with `y=yes`, because every stored exact-match example has e = T. It is a different program with a different key, so a `ZkVmVerifier` that pins the production key refuses its proofs. Nothing on chain stops a deployer from pinning the test key instead: on Anvil that is how M4 task 3 tests it. Outside Anvil its key must never be deployed. Both builds are made reproducibly in linux/amd64 by `wrapper/scripts/build-guest-reproducible.sh` (SP1's image `ghcr.io/succinctlabs/sp1:v6.10.0`, digest `sha256:9363a700...99f1`): production `sekisho-agg.elf` sha256 `83e8e923...021b`, program key `0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a`; TEST build sha256 `a66aa238...1c7e`, key `0x0001f39f580c9354932370692637ee115600ddaaf4ccf702914214635b04eff3`. Three clean builds gave the same bytes. The execute-mode selftest passes 23 of 23 with these two ELFs (Apple M3 Max, macOS 15.7.3, Docker under Rosetta, 4 December 2026). The deploy script refuses the TEST key outside Anvil and requires the production key there. A guest change gives new keys: rebuild, review, and update the pins in the script and in `Deploy.s.sol` in the same change.

The aggregation program key is immutable inside `ZkVmVerifier`; updating the guest deploys a new `ZkVmVerifier` and swaps `verifier` via a delayed `SekishoConfig` epoch. Proof ELFs are built in linux/amd64: a macOS build gives a different program key. The host (`wrapper/host`, `sekisho-wrap`) builds the inputs, runs everything in SP1 execute mode, and has a `prove` command (stages compressed, aggregation Groth16, on the Succinct prover network) that refuses to run without explicit spend approval. Before any request, `prove` checks locally that the aggregation ELF's key is the key the gate pins (`--program-vkey`), that the stage inputs are those of the case, and that the aggregation commits the case's claim in execute mode. Details and numbers in [S1-results](spikes/S1-results.md).

### 2.7 Direct verification is ruled out

| Quantity | Value | Source |
|---|---|---|
| FlashProve proof, Maverick | 18.78 MB on average | [performance](https://github.com/anthropics/FlashProve/blob/9e2bdd8ff5bf9c62f18263d7dac189b0400b260c/guide/performance.md) |
| C++ verifier time | about 21 s on one thread, up to 3.53 GB memory | same |
| Transaction gas cap | 16,777,216 | [EIP-7825](https://eips.ethereum.org/EIPS/eip-7825) |
| Calldata floor | 10 gas per zero byte, 40 per non-zero byte | [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623) |

18,780,000 bytes × 10 gas = 187.8 million gas in the best case for calldata alone: 11.2 times the cap. If most bytes are non-zero it approaches 751 million gas (40 gas per byte), about 45 times the cap.

Our own run of the pinned `cp_verify` on FlashProve's `full-size` example took 12.09 s with 3.77 GiB peak memory natively on an Apple M3 Max (macOS 15, default threads), and 18.67 s with 3.29 GiB in Ubuntu 24.04 arm64 under Docker on the same machine, one run each, 4 December 2026 ([M1-results](spikes/M1-results.md)).

## 3. Pipeline

```
pipeline/
  pyproject.toml
  sekisho/
    codec.py          PromptCodec mirror; differential-tested against the contract
    template_gen.py   builds the prompt template from the pinned tokenizer (fixtures/template/)
    features_ref.py   reference of the gate's feature rules, for fixtures and tests only
    scenarios_gen.py  writes fixtures/scenarios/ and the forge codec test vectors
    score_set.py      builds fixtures/score-set/ and applies the M1 check 5 pass criterion
    claim.py          modelId, configHash, requestHash, claimDigest (§ 2.4, § 2.5)
    config.py         configuration from the environment only; Anvil dev keys only on chain 31337
    chain.py          JSON-RPC client, typed gate, bridge and MockVerifier calls, custom errors by name
    features.py       reads a Queued event and the gate's stored features; cross-checks against codec.py
    watch.py          polls Queued events, runs one job per withdrawal
    prove.py          prover backends; writes the request and token files; runs cp_verify locally
    wrap.py           runs the SP1 host (`sekisho-wrap`) on the verified proof
    submit.py         sends submitVerdict and waits for the receipt; route labels
    keeper.py         calls escalate after GRACE and finalize after unlockAt
    fixtures.py       replay mode: serves precomputed proofs; the D1 to D4 replay runner
    status.py         JSON lines journal and an HTTP status feed (/status, /withdrawals, /journal)
    cli.py            `sekisho run`, `replay D1..D4|all`, `prove --withdrawal N`, `status`, `keeper`
  tests/
```

Rules:

- **Read features from the chain, never recompute them.** The pipeline reads the gate's stored `Features` and calls `requestOf(id, v)` to cross-check its own codec output byte for byte before proving.
- **Verify before wrapping.** Every proof runs through the pinned `cp_verify` locally (exact match, exit 0, last line `YES`) before the wrapper sees it.
- **Both verdict candidates.** The model's output decides the verdict; the pipeline never chooses it. It proves the request with the token the model produced. If the model's reply is neither verdict token followed by the end token, the job fails and the withdrawal takes the slow path.
- **Wrap check.** `wrap.py` runs `sekisho-wrap execute` first and requires it to print `COMMITTED claimDigest` equal to the gate's `claimDigestOf(id, v)`. Only then does it run `sekisho-wrap prove`, whose `groth16 proof 0x...` line is the exact `proof` for `submitVerdict`. `prove` spends money: the pipeline runs it only with `SEKISHO_WRAP_PROVE=1` and the spend caps set, and the host also needs `SEKISHO_ALLOW_PROVER_SPEND=yes`.
- **Prover backends.** Chosen by `SEKISHO_BACKEND`:

| Backend | Verdict from | Proof |
|---|---|---|
| `local` | The model, through FlashProve `cp_prove` on an H100 host: both candidates go in, at most one is proved | `cp_prove`, then `cp_verify` |
| `gateway` | A FlashProve proving gateway such as [Akashi](https://github.com/Lucid-Computing/akashi) | Not implemented: no gateway API is pinned yet |
| `fixtures` | The precomputed proof whose request matches (replay) | From `fixtures/manifest.json` and the release |
| `mock` | `mock-rule-v1`, a fixed rule on the stored features. Not the model | None. Anvil with `MockVerifier` only: the pipeline arms `MockVerifier` with the gate's own digest. Every line says `route=mock` and "not verified by proof" |
| `offline` | Nothing (scenario D4) | None |
| `auto` (default) | `mock` on an Anvil `MockVerifier`, else `fixtures`, chosen per job from its epoch's route | |

The `mock` backend refuses any chain but Anvil and any route but `mock`. Only route `sp1-groth16` is labelled "verified by proof", in the pipeline and in the app.

## 4. Wrapper

```
wrapper/
  core/    checks A2 to A12, the claim encodings, stage input packing; shared by guest and host, tested natively
  guest/   the aggregation guest (Rust): checks the four cpv.elf runs, commits claimDigest (§ 2.6)
  host/    sekisho-wrap: builds inputs, runs stages and aggregation in execute mode, a gated prove command
  scripts/ env.sh (paths), build-guest.sh, test.sh
```

The stage guest `cpv.elf` (the pinned C++ `cp_verify` with ethorhil's patch) is not in this repository; the host takes it by path and checks its sha256. `make wrapper-unit` runs the native unit tests and is part of `make check`. `make wrapper` adds the guest builds and the execute-mode selftest on FlashProve's small example (minutes on first run); `wrapper/scripts/test.sh --full-size` adds the full-size example (about 30 minutes, 13.4 GiB peak memory). See [wrapper/README.md](../wrapper/README.md).

The zkVM is SP1. Two third parties already wrapped the FlashProve verifier in SP1 in November 2026; [S1](spikes/S1-onchain-verifier-route.md) lists what they report and how we reproduce it. The [WebAssembly build of the FlashProve verifier](https://github.com/AbdelStark/flashprove-wasm-verifier) shows the verifier compiles outside its native toolchain; [the Bend port](https://github.com/AbdelStark/flashprove-bend-verifier) is a second independent implementation useful as a cross-check.

## 5. Web app

```
app/   Vite, React, TypeScript, viem, wagmi, @ethereumjs/vm
  #/            the page: a top bar, a widget that takes one withdrawal through four steps (Request,
                Maverick, Proof, Gate), an Activity panel, and a stage that draws where the money is
  #/pass/<id>   Details: one withdrawal. Its four steps (queued, model, proof, gate) with their buttons, and
                under disclosures: the request as a square of T tokens that the reader can change, the
                decoded prompt, request hash, claim digest, checks redone in the browser, the epoch (model
                ID, verifier), what a proof shows and not
  #/runs        Runs. Anvil: buttons that run D1 to D4. Otherwise: the recorded transactions of the public runs
```

The app is one page with two screens of depth behind it. Addresses of earlier versions still open something: `#/inspector/<id>` opens Details, `#/scenarios` opens Runs, and any other hash opens the page (`app/src/router.ts`).

### 5.1 Places

The app shows a stack in one of two places. It does not show a public chain itself: a stack with a recorded deployment opens only as a sandbox.

- **Sandbox** (every stack with a recorded deployment). A chain in the browser tab (`app/src/sandbox`, `@ethereumjs/vm`, Prague rules). At start the app reads the stack's deployment and deposit transactions from the public chain by hash (`deployments/<name>.txs.json`, up to the first withdrawal, with the shared `Create3Factory` transaction first) and runs them again from the same sender and nonce. Every contract then sits at its public address with the same code, so a request built there for the recorded withdrawal equals the public one, and the wrapped proof binds it. Nothing is signed and nothing is sent to a network: a sender is an address taken at its word. What the visitor sends is kept for the tab (session storage) and replayed on a reload; a new visit starts again from the deployment, since a withdrawal saved longer would be past its grace hour. The transactions read from the public chain never change and stay cached across visits. `Reset` in the top bar forgets what was sent. Blocks are stamped in 12 second slots (`SLOT` in `app/src/sandbox/chain.ts`) from the top of the hour the sandbox started in; the clock follows the wall clock and can be moved forward.
- **Anvil devnet.** The app signs with Anvil's public default accounts.

**A stack starts where its story is.** When a stack's run on record is not for withdrawal No. 01, the sandbox also replays the recorded `queue N` transactions that come before the recorded verdict (`queuedBeforeRun` in `app/src/sandbox/setup.ts`). D1's run is for No. 01, so D1 starts empty. D2's run is for No. 05, so D2 starts with `queue 1` to `queue 4` replayed: four withdrawals wait at the gate, and the visitor requests the fifth, the one on record. The gate counts outflow by clock hour (§ 2.2). If the clock hour has turned since those four were queued, the fifth request no longer builds the recorded message. The form detects this before the request and offers `Reset`.

In the sandbox and on Anvil the top bar has a wallet. In the sandbox it is a demo wallet with two accounts and no key: the recipient of the recorded D1 withdrawal, and the stack's council. On Anvil the two accounts are Anvil accounts 0 and 1. A request needs a connected wallet; the bridge's operator posts it, as on a rollup bridge. The page's other writes need no wallet. The verdict, `escalate` and `finalize` go from a relayer address (the demo wallet in the sandbox, account 0 on Anvil). The council's `cancel` and `releaseEarly` go from the council's address (taken at its word in the sandbox; account 1's key on Anvil), and the page shows them in a frame that names that address. On the Details screen a council button asks for the council account: the first click switches the wallet to it, the second sends.

### 5.2 The page

**Top bar.** The name, the place (`Sandbox`, or `Anvil devnet`; a label, since the sandbox is the only mode offered for a Sepolia stack), `Reset` (sandbox only), the chain's clock with `+1 h` and `+7 d` (sandbox and Anvil only), `Activity` with the number of withdrawals at the gate, `Runs`, and the wallet.

**Widget.** It shows the withdrawal the visitor requested in this visit, or the form of a new one. The step it shows is derived from the chain and from the replay (`stepOf` in `app/src/lib/flow.ts`). The visit keeps only a pointer to the withdrawal and how far its replay went, in the tab's session storage, so a reload lands on the same step.

1. **Request.** With more than one stack, the step starts with a choice of story, one per stack with a run on record (`storyOf` in `app/src/lib/story.ts`): `Clean withdrawal`, 1.5 mWETH (D1), or `Try to drain`, 150 mWETH (D2). The choice switches the stack on the same page: the app starts every stack's chain at boot, the others in the background, and keeps each one's state, so the page does not reload (`app/src/main.tsx`). In the sandbox, a story whose run the gate has numbered past (after `New withdrawal`, or on coming back to it) starts again from its deployment, so step 1 always offers both runs. Then `From Vault` with the bridge's balance of mock WETH, the typed amount, `To Wallet`, the cap line, and one button. The form starts on the next withdrawal on record for the stack: the fixture withdrawal whose number the gate gives next (`presetFor` in `app/src/lib/form.ts`). With that amount the request goes out with the record's recipient and rollup hash, so the gate builds the recorded message. In the sandbox the amount is fixed to the record's, with a line that says no model runs and the run is replayed. `Other amount` opens the field; a note then says that only the recorded amount has a run to replay, and that this withdrawal waits the grace hour and goes to the council, with `Back to` the recorded amount. With no withdrawal on record for the next number (D1 after No. 01), the field is open and the note offers `Start over`. Any other amount goes to the connected wallet. On the mock route and on a public chain the field is open as before.
2. **Maverick.** A chat, text only. Its text is real: the system prompt and the four example exchanges of the template (`fixtures/template/template.json`), then the message the gate wrote for this withdrawal, decoded from `requestOf`. The visitor sends the message. What comes back depends on the mode (§ 5.3). Once the grace hour of the withdrawal is over, the gate takes no verdict for it: the text box gives way to `Too late for a verdict`, with the hour it ended, `Start over` in the sandbox, and `Escalate` as the step's button.
3. **Proof.** The transcript, three rows (model, prompt, reply) that the proof binds, and a seal drawn from the model ID, the request hash and the claim digest. The proof is the one on record. The step states its size in bytes, read from the calldata of the Sepolia verdict transaction, and links that transaction. Nothing is proved in the tab.
4. **Gate.** `Withdraw` after CLEAN, `Submit to gate` after FLAG. Both send `submitVerdict(id, v, proof)`. On a proof route the proof is the recorded one. The outcome is the chain's: released, or held with a live countdown and the gate's reason (`suspicious`, `cap` or `timeout`), or cancelled. A refusal (`ProofRejected`) is shown as refused, and nothing moves. `New withdrawal` returns to step 1.

**The cap line.** The form shows `Fast path, 24 h` as `fastOutflow24h + amount` over the cap, in mock WETH. `fastOutflow24h` is the gate's view for the token: what left by the fast path in the last 24 clock hours. The cap is `FAST_CAP_BPS` of the bridge's balance now (500, so 5%, read from the gate on the devnet and on both Sepolia stacks). Past it the line says `Over cap`. The test is the gate's own (§ 2.2): a CLEAN verdict over the cap locks the withdrawal with reason `cap` (`capLine` in `app/src/lib/form.ts`).

**Held.** A held withdrawal shows the council's frame with the council's address and two buttons, `← Cancel` and `Release →`. Once the latest block's time has reached `unlockAt`, anyone may `Finalize`. Every deadline is decided on the latest block's time, so the page does not offer a call before the gate would take it.

**Activity.** A panel from the top bar: every withdrawal at the gate, newest first, with its number, amount, word, state and a link to its Details. Rows carry what the gate allows now: the council's cancel (pending or locked) and release (locked), `Escalate` once the grace hour is over, `Finalize` once the lock is over. On a public chain the rows carry no button. Following a link closes the panel.

**Stage.** A band under the widget, drawn on a canvas from a pure function of the app's state (`sceneOf` in `app/src/stage/scene.ts`). The vault is the bridge's balance of mock WETH over 1,000 cells, or 500 or 100 on a narrower window (§ 5.7). The bridge keeps the funds until the gate releases them, so the amount of a withdrawal that has not ended is drawn as reserved cells and as a packet on the line. The wallet is the connected wallet's balance. The visitor's packet stands at the Maverick stop, then at the Proof stop, then at the gate; a held one stands at the bolted gate in red. Other waiting withdrawals are small marks before the Maverick stop. Money that passes through the gate goes behind its right post and in front of its left one.

### 5.3 Three modes

The app never runs the model or a prover, and nothing in the sandbox stands in for either. A reply and a proof exist only for the runs on record: D1 withdrawal No. 01 (1.5 mock WETH, CLEAN) and D2 withdrawal No. 05 (150 mock WETH, SUSPICIOUS, shown as FLAG).

| Mode | When | What the widget does |
|---|---|---|
| Run on record | Sandbox, and the gate asks for the very claim a recorded run proved | The chat replays the recorded word. The Proof step brings out the recorded proof. The gate in the tab checks it with the real verifier code |
| No reply on record | Sandbox, any other request | The message is sent and no reply comes: `No reply on record for this message`. The only way on is the gate's slow path: wait the grace hour (or `+1 h`), `Escalate`, held with reason `timeout`, then the council or `Finalize` |
| Mock route | Anvil with `MockVerifier` | No chat: no model ran. Step 2 is named `Stand-in`, and the visitor chooses the stand-in's word by hand. Step 3 says `No proof on the mock route`. The app arms `MockVerifier` with the gate's own digest for that word, then submits. The gate's card says `Accepted on route mock. No proof was checked.` |

**A run on record.** A run is a `verdict <id> <WORD>` entry of a stack's record that did not revert (`app/src/state/recorded.ts`). The app reads its word and its proof bytes from the calldata of that public transaction. It reads the claim digest the proof was accepted for from the transaction's `Verdict` event. Some nodes of a public RPC no longer serve an old receipt. Then the app reads the digest from the public gate's `claimDigestOf(id, v)`, which is what the gate computed when it emitted the event, and takes the record's own status for the transaction having succeeded. Either way the run is only an offer. It serves a withdrawal only when the sandbox gate's own `claimDigestOf(id, v)` equals that digest, and the gate in the tab then verifies the proof itself with the deployed verifier code and refuses what it does not bind.

The Details screen can send the recorded proof with the other word, with one byte flipped, or the proof of another run. The gate refuses each with `ProofRejected`.

Reproduce the sandbox check: `SEKISHO_LIVE_RPC=<Sepolia RPC URL> pnpm exec vitest run src/sandbox/boot.live.test.ts` replays both Sepolia stacks (D2 with its first four withdrawals), sends the recorded withdrawals and proofs, and checks the refusals. It passed on 2026-12-11 (Apple M3 Max, node 22.14, `@ethereumjs/vm` 10.1.3, RPC `ethereum-sepolia-rpc.publicnode.com`, working tree on 7eb9d7d plus this change). Gas in the sandbox follows the Prague schedule and is lower than on Sepolia. The D1 verdict used 466,149 gas in the sandbox (read on the Details screen, same day and machine) and 748,509 on Sepolia (`deployments/sepolia-D1.txs.json`).

### 5.4 What `Verified` means

`Verified` means one thing: the gate accepted this withdrawal's verdict on route `sp1-groth16`. The app reads the route from the gate's `Verdict` event (`verifiedByProof` in `app/src/lib/flow.ts`). So the word shows only after the verdict transaction has succeeded, and never on another route. On the page it is the only use of yellow: the three ticks and `Verified` in the gate's card, the mark in the step bar, and the seal at the stage's gate. On Details it is the `verified by proof` state, the yellow verdict cell of the square, and the yellow seal when the gate acted on that verdict (a fast release, or a lock with reason `suspicious`).

`Verified` says the proof was checked. It does not say the withdrawal was released: a FLAG verdict is verified and held, and a CLEAN verdict over the cap is verified and held with reason `cap`. On the mock route nothing is yellow, and a word is called the stand-in's word, never the model's. A withdrawal with no verdict (escalated, or still waiting) shows no word and no `Verified`.

On a FLAG transcript the Proof step marks the `outflow_1h_bps` line and states its plain reading, for example `75.00% of the vault this hour`. That is a fact about the message. The app does not say why the model answered FLAG.

### 5.5 Details and Runs

Details (`#/pass/<id>`) renders the token sequence back to text using a compact generated JSON lookup map (`fixtures/template/vocab_subset.json`) covering only the token ids `PromptCodec` can emit (template tokens, decimal/hex digit tokens, verdict and end tokens, filler token). This avoids bundling a multi-MB BPE tokenizer in the browser while showing exactly what the model saw. A square draws the same `T` token ids, one mark per token in reading order. The reader can change tokens of the request there; the browser recomputes the request hash and the claim digest, to show that a changed request no longer matches the gate's digest. That trial is local: it sends nothing.

Details also carries its own buttons for a withdrawal that has not ended: replay the run on record one click a step, send the verdict, send a wrong proof, skip the wait, escalate, finalize, and for the council cancel and release.

Runs (`#/runs`) shows the transaction records on a public chain and in the sandbox, reverted transactions included. On Anvil it stands in for the prover on the mock route: it arms `MockVerifier` with the gate's own digest and submits, and labels that step as a mock stand-in.

### 5.6 Configuration

The app reads the chain directly; it builds its feed from the gate's events and does not need the pipeline's status feed. Its runtime config comes from the same deployment file as the pipeline: the Vite dev and preview servers serve `/sekisho-config.json` from `deployments/<name>.json`, read on every request. `SEKISHO_DEPLOYMENT` (a name under `deployments/`, default `anvil`, or a path ending in `.json`) and `SEKISHO_RPC_URL` choose them; the pipeline reads the same two variables. For the app, `SEKISHO_DEPLOYMENT` may list several stacks on one chain, comma separated; the app shows the first and switches with `?stack=<name>`. For each stack the config also carries `startBlock`, the first block of `deployments/<name>.txs.json` when that file exists, else 0 (the app scans from there), and `records`: the transaction records `deployments/<name>.txs.json` and, for a name `<chain>-<x>`, every `deployments/<chain>-*.txs.json`. Off Anvil and outside the sandbox the app reads 2 blocks behind the RPC's head. ABIs are generated from `contracts/out` (`pnpm gen:abi`); `pnpm lint` fails when they are stale.

On Anvil the app signs with Anvil's public default accounts and refuses any other chain id for them. The app never signs for a public chain; sending there would need a wallet connector, which it does not have.

### 5.7 Look and sizes

The look is the app's own. The page's sheet is `app/src/ui/sekisho.css`; Details and Runs have theirs in `app/src/ui/legacy.css`. The ground is near black. There is one typeface, Geist Mono (OFL), self-hosted through the `@fontsource-variable/geist-mono` package: the app asks no font service at run time. Colour has fixed meanings: yellow for verified by proof, red for FLAG and held, green for CLEAN; the money's colours live on the stage. Every number names its source. Motion needs a cause, and stops under `prefers-reduced-motion`.

The page is desktop first. A narrower window drops things; nothing is redesigned for it.

| Window | What changes | Source |
|---|---|---|
| Any width with the stage | The page takes the largest vault and wallet with which the line holds: the queue and the two stops keep at least 110 px beyond their bays, and the gate stays clear of them. The gate shrinks first, then the dots, then the boxes. Large: 50 by 20 cells (1 mWETH a cell on the 1,000 mWETH stacks). Medium: 25 by 20 (2 mWETH). Small: 10 by 10 (10 mWETH). At 800 px high the large size holds down to about 1,160 px wide, the medium to about 910, the small to about 760 | `layoutOf`, `SIZES`, `LINE_MIN` in `app/src/stage/layout.ts` |
| Under the small size, or with less than 360 px left for the widget (about 640 px high) | The stage is dropped. The widget sits under the top bar and the page scrolls | same |
| Any size with the stage | The widget stands under the top bar with a gap of 12% of the room between the top bar and the stage, 16 to 72 px. The gap gives way first, so the widget keeps 448 px for its proof and gate steps | same |
| Under 1,424 px wide | Activity is 392 px wide and drops its `Details` column. The number of a row stays a link to its Details | `app/src/ui/sekisho.css` |
| 1,240 px wide or less | The top bar drops the `Time` label and the date | same |
| 1,000 px wide or less | The top bar takes two rows. The page measures it, and the widget, the stage and Activity stand under it | same, and `app/src/page/barHeight.ts` |
| 560 px wide or less | The top bar drops the clock, its skips and `Runs`. The widget takes the full width | same |

## 6. Fixtures

```
fixtures/
  manifest.json     each artifact: name, sha256, size, release URL, how it was made (command, commit, host, date)
  scenarios/D1.json withdrawal inputs, expected features, expected request hash for each verdict (also D2)
  template/         template token ids, decoded text, and vocab_subset.json for the app's Details screen
  score-set/        the GPU session's request set: expected.tsv, set.tsv, sha256sums.txt in git;
                    requests/ (the .req files and tokens.json) built on demand, not in git
```

The entry format of `manifest.json` is in [`fixtures/README.md`](../fixtures/README.md#manifestjson).

Proofs (about 19 MB each) and wrapped proofs live in GitHub releases of this repository, never in git.

## 7. Tests

| Layer | Test |
|---|---|
| Contracts | Unit tests per function, state transition, `Verdict.None` rejection, zero-balance and >100% bps clamping, and stale hourly bucket reset; fast-path cap (a CLEAN verdict over the cap locks, a split drain stops at the cap, the cap frees up after 24 hours); invariant tests for S1 to S6 (Foundry invariant runner, handler with bridge, gate, council and a mock verifier) |
| Bindings (negative controls) | A valid proof is refused when any of these differ: model ID, config hash, policy, config epoch (post-queue config change), template/codec, withdrawal id, chain id, gate address, verdict token, verifier, one field digit, one template token. Also: replay on a second withdrawal, verdict after GRACE, verdict on a Locked withdrawal. Each control has a positive control. The controls run against the test stub codec and again against the real `PromptCodec`; with the real codec, "one template token" uses a copy with exactly one template token changed |
| Codec | Differential: Solidity `requestHash` equals Python `codec.py` for 10,000 random feature sets, plus full token arrays, request files, the template hash and the errors; decoded text matches the template; a devnet test checks the gate's `requestOf`, `requestHashOf` and `claimDigestOf` against `codec.py` for D1, D2 and more withdrawals |
| Proof | `cp_verify` accepts the D1 and D2 proofs; rejects a changed filler token on our own proof (§ 2.3, condition A) |
| Proof route | The guest's verdict matches native `cp_verify` on every fixture and on a tampered proof; the guest's `claimDigest` equals the contract's for D1 and D2; gas of `submitVerdict` recorded in a gas snapshot |
| End to end | D1 to D4 on Anvil from the CLI, then from the app (Playwright) |

## 8. Deployment

```
contracts/script/Deploy.s.sol   bridge, gate, config, codec, verifier adapter, mock tokens (and SP1's verifier with zkvm)
scripts/devnet.sh               anvil + deploy + seed deposits; optionally the pipeline (DEVNET_PIPELINE)
scripts/scenarios.sh            D1 to D4 from the CLI on a fresh devnet (make scenarios)
scripts/testnet.sh              one Sepolia scenario (D1 or D2) on its own stack: deploy, deposit, queue, submit the wrapped proof
scripts/verify-sepolia.sh       verify one Sepolia stack's contracts on Sourcify
```

- Local: `scripts/devnet.sh` starts Anvil (chain id 31337), deploys the stack with the real `PromptCodec` and `MockVerifier`, seeds 1,000 mock WETH and 2,500,000 mock USDC, and writes `deployments/<DEVNET_NAME>.json` (default `anvil`). By default it runs the chain only. `DEVNET_PIPELINE=mock|fixtures|auto|offline` also starts `sekisho run` with that backend, its keeper and its status feed (`DEVNET_STATUS_PORT`, default 8787). The app runs separately from `app/` and reads the same deployment file (§ 5). `ANVIL_TIMESTAMP` sets the genesis time, so the scenario fixtures can be replayed at their own timestamps (they start at `T0` = 1796126400). The 7-day lock is skipped with `evm_increaseTime`.
- `VERIFIER=zkvm` deploys `ZkVmVerifier` instead of `MockVerifier`. It needs `SP1_PROGRAM_VKEY`, the aggregation guest's program key. `SP1_VERIFIER` names an SP1 verifier already deployed (on Sepolia: SP1's gateway or its v6.1.0 Groth16 verifier); without it the script deploys SP1's v6.1.0 Groth16 verifier after the gate, at a predicted address it then checks. In zkvm mode the deployment JSON also holds `sp1Verifier` and `programVKey`. On Anvil any non-zero key is allowed (the test guest of [S1-results](spikes/S1-results.md) uses its own). Outside Anvil the script requires the production key `0x0018dc82...fd3a` and refuses test keys, SP1's `SP1MockVerifier`, and an SP1 verifier for another circuit version (§ 2.6).
- One-command scenarios: `make scenarios` starts a fresh devnet on a free port at `T0`, runs `sekisho replay all` (D1 to D4, each from the same fresh state by `evm_snapshot` and `evm_revert`) and stops it. With `MockVerifier` it uses the labelled mock backend. `make app-e2e` runs the same four scenarios from the app in Playwright on its own devnet.
- Deterministic addresses: with the defaults, Anvil account 0 deploys from nonce 0 in a fixed order (mock WETH, mock USDC, codec, verifier, config, bridge, gate). With `VERIFIER=zkvm`, `ZkVmVerifier` takes the verifier's place and SP1's verifier comes last, so the order is the same. The gate lands at `0x0165878A594ca255338adfa4d48449f69242Eb8F`, the address `fixtures/scenarios` pin. Each scenario assumes a fresh devnet. Roles use Anvil's public default accounts: 0 deployer, 1 council, 2 operator, 3 depositor; the pipeline submits from account 4.
- CREATE3 addresses (public demo): `CREATE3_LABEL` deploys every contract through `Create3Factory` (`contracts/src/deploy`), at `Deploy.create3Address(deployer, label, name)`. That address depends only on the deployer's address, the label and the contract's name: not on the deployer's nonce, the creation order or the constructor arguments. The factory comes from the deterministic deployment proxy (`0x4e59b448...956C`) with a pinned salt and creation code, at `0x5823c469...a869` on any chain that has the proxy; it is frozen, and `Create3Factory.t.sol` fails if its code changes. The script creates it if it is missing. Each Sepolia scenario has its own stack, `CREATE3_LABEL=sepolia-<name>-v1`, so each starts at withdrawal 1. `fixtures/scenarios/sepolia` pins those gates for one deployer (`scenarios_gen.py --sepolia-deployer`), and `SepoliaScenarios.t.sol` replays them through the CREATE3 path. So the D1 and D2 proofs are made before the deployment, and the same proofs serve Sepolia and a local fork of Sepolia (`anvil --fork-url`, chain id 11155111), which is the local rehearsal. A label is used once: a deployment that succeeds with a wrong argument spends its addresses, and the proofs then need a new label. A deployment that reverts spends nothing. The live D2 run must post its five withdrawals in one clock hour, in the fixture's order.
- Sepolia run: `scripts/testnet.sh D1|D2` runs one scenario on its own stack. `TESTNET_RPC_URL=sepolia` targets Sepolia, with the RPC URL and the deployer key from `.env`. The URL of an Anvil fork of Sepolia targets the rehearsal: there the script impersonates the deployer and never signs with the real key. Without `--broadcast` it runs a read-only preflight, plans the deployment and sends nothing. On Sepolia, `--broadcast` also needs `TESTNET_OWNER_APPROVED=sepolia-<name>-v1`. `Deploy.s.sol` plans the deployment by simulating it on the target chain, with every check it makes outside Anvil. The script then sends each planned create with `cast`, at the node's gas estimate plus 20 %. The reason is Sepolia's Amsterdam fork: creating code costs about 1,550 gas per byte there (`cast estimate` of synthetic creations on Sepolia, 2026-12-09), and forge's local simulation (evm `prague`) underestimates that by about 5 times, so forge's own gas limits ran out of gas on a Sepolia fork. Before any deposit the script checks the deployed stack: timers, cap, council, config epoch 0, the verifier's program key and SP1 verifier, and an `eth_call` showing the deployed verifier accepts the wrapped proof and refuses another claim. It then makes the fixture's deposits, queues its withdrawals in one clock hour (it does not start queueing with less than `TESTNET_MIN_HOUR_LEFT` seconds left in the hour, default 1,200), checks `claimDigestOf` against the wrapped proof's public values and submits the proof of the primary withdrawal. Each step reads the chain first, so a stopped run resumes. It writes `deployments/<prefix>-<name>.json` (the addresses; prefix `sepolia` on Sepolia, `fork` by default on a fork) and `deployments/<prefix>-<name>.txs.json` (every transaction: step, hash, block, gas used). `scripts/verify-sepolia.sh D1|D2` then verifies the stack's contracts on Sourcify from the addresses and the deployment plan kept in git (`deployments/sepolia-<name>.plan.json`).
- Council action: `scripts/council-cancel.sh D1|D2 ID... [--broadcast]` cancels withdrawals on a demo stack from the council, so their funds stay in the bridge. Each one must be Pending or Locked; it skips one already Cancelled and refuses any other status. It targets Sepolia or an Anvil fork like `testnet.sh`. On a fork it impersonates the council and the deployer and signs nothing; on Sepolia, `--broadcast` also needs `TESTNET_OWNER_APPROVED=council-<name>`, and the council key comes from `.env`. If the council holds less than 0.002 ETH, the deployer first sends it 0.005 ETH. Gas limits are the node's estimate plus 20 %, with a floor of 300,000 on a fork, because Anvil 1.8.6 estimates 21,000 for a transfer to an empty account while Sepolia under Amsterdam estimated 207,391 (2026-12-09). It appends its transactions to `deployments/<prefix>-<name>.txs.json`.
- Testnet: **Sepolia** (SP1's Groth16 verifier is deployed there and tooling support is strong). The D1 and D2 stacks are deployed there; their addresses are in `deployments/sepolia-D1.json` and `deployments/sepolia-D2.json`, and the run is in [MILESTONES M6](MILESTONES.md#m6-sepolia-demo). Each stack deploys its own SP1 v6.1.0 Groth16 verifier, not SP1's gateway. The council is a dedicated account, apart from the deployer, who is also the bridge operator and the depositor; `scripts/testnet.sh` refuses a council that is the deployer, the zero address or an Anvil default account. The council is immutable in both stacks. All contracts are verified on Sourcify. Outside Anvil the deploy script refuses `MockVerifier` and a placeholder `modelId` or `configHash`. On any chain it refuses an empty council, zero parameters, `LOCK <= GRACE`, and environment values that do not fit their type. Sepolia uses the `7 days` / `1 hour` defaults (the council cancelled D2's five withdrawals live on 2026-12-09, the four Pending and the Locked one; lock expiry is tested on Anvil), or a clearly labelled short-window demo deployment via constructor args if live timeout walkthroughs are needed.
- Secrets come from the environment only; no key is ever written to the repository.

## 9. Binding checklist

Every item has a negative control in section 7. The controls run against both the test stub codec and the real `PromptCodec`.

| What | Bound by |
|---|---|
| The model | `modelId` in `ConfigEpoch`, inside `claimDigest`; the FlashProve verifier checks the proof against it |
| Its public configuration | `configHash` in `ConfigEpoch`, recomputed in the guest |
| Acceptance policy | `policy = exact match` in the digest; the guest requires the exact-match `YES` |
| Config epoch | `w.configEpoch` snapshotted at `queue()`; subsequent config updates cannot alter an existing withdrawal's claim or verifier |
| The prompt and template | `requestHash` built on chain by the epoch's pinned `IPromptCodec` from stored features |
| The withdrawal | Fixed-width 80-token domain separator (chain id, gate, withdrawal id) inside the request |
| The verdict | Verdict token at P inside the request: CLEAN for `Verdict.Clean`, FLAG for `Verdict.Suspicious` |
| One verdict only | Gate status check |
| The verifier | Adapter in `ConfigEpoch`; its label in the `Verdict` event |
