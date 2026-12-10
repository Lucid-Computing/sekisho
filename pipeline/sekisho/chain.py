"""JSON-RPC client and typed views of the Sekisho contracts. SPEC § 2.

Pinned stack: httpx for JSON-RPC, eth-abi for ABI encoding, eth-account for signing. Transactions are
signed locally with a key from the environment (sekisho.config) and sent raw, so the same code runs on
Anvil and on a public chain. Anvil-only helpers (snapshot, time travel) refuse any other chain.
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from enum import IntEnum
from pathlib import Path
from typing import Any, cast

import httpx
from eth_abi.abi import decode, encode
from eth_abi.grammar import TupleType, parse
from eth_account import Account

from sekisho.codec import Features, Verdict, keccak256
from sekisho.config import ANVIL_CHAIN_ID

FEATURES_T = "(uint16,uint32,uint32,uint32,uint16,bool)"
WITHDRAWAL_T = f"(address,uint256,address,uint64,uint64,uint64,uint8,uint8,{FEATURES_T})"
EPOCH_T = "(bytes32,bytes32,uint8,address,bytes32,address)"


class Status(IntEnum):
    """Mirror of `Status` in SekishoTypes.sol."""

    NONE = 0
    PENDING = 1
    RELEASED = 2
    LOCKED = 3
    CANCELLED = 4


class RpcError(RuntimeError):
    """The node answered with a JSON-RPC error that is not a revert."""


class Reverted(RuntimeError):
    """A call or transaction reverted. `reason` is the decoded custom error, if known."""

    def __init__(self, data: bytes, reason: str, receipt: dict[str, Any] | None = None) -> None:
        super().__init__(reason)
        self.data = data
        self.reason = reason
        self.receipt = receipt


def selector(signature: str) -> bytes:
    """First four bytes of keccak256(signature)."""
    return keccak256(signature.encode())[:4]


def topic(signature: str) -> str:
    """Event topic 0 as 0x hex."""
    return "0x" + keccak256(signature.encode()).hex()


def arg_types(signature: str) -> list[str]:
    """Top-level argument types of `name(types...)`."""
    inner = signature[signature.index("(") :]
    if inner == "()":
        return []
    t = parse(inner)
    assert isinstance(t, TupleType)
    return [c.to_type_str() for c in t.components]


def calldata(signature: str, *args: object) -> bytes:
    """ABI calldata for `signature` with `args`."""
    return selector(signature) + encode(arg_types(signature), list(args))


def bytes32_label(word: bytes) -> str:
    """A bytes32 short string label ("mock", "fast"), trailing zeros stripped."""
    return word.rstrip(b"\0").decode("ascii", errors="replace")


def addr(word: str | bytes) -> str:
    """Lowercase 0x address from a hex string or a 32-byte word."""
    if isinstance(word, bytes):
        return "0x" + word[-20:].hex()
    return "0x" + word.lower().removeprefix("0x")[-40:].rjust(40, "0")


# Custom errors of the gate, config, bridge, codec and mock verifier, for readable refusals.
ERRORS: tuple[str, ...] = (
    "ZeroAddress()",
    "ZeroParameter()",
    "ParameterTooLarge()",
    "BridgeMismatch(address)",
    "NotBridge()",
    "NotCouncil()",
    "UnknownWithdrawal(uint256)",
    "InvalidVerdict()",
    "WrongStatus(uint256,uint8)",
    "GraceExpired(uint256)",
    "GraceNotExpired(uint256)",
    "StillLocked(uint256,uint64)",
    "ProofRejected(uint256,bytes32)",
    "TemplateMismatch(bytes32,bytes32)",
    "LockNotAboveGrace(uint64,uint64)",
    "CodecCannotEncodeToken(uint16)",
    "BadPolicy(uint8)",
    "BadEpoch()",
    "ProposalPending()",
    "NoProposal()",
    "TooEarly(uint64)",
    "UnknownEpoch(uint64)",
    "ChainIdTooLarge(uint256)",
    "WithdrawalIdTooLarge(uint256)",
    "FieldTooWide(uint8,uint256)",
    "UnknownTokenIndex(uint16)",
    "BadTokenList()",
    "UnknownToken(address)",
    "ZeroAmount()",
    "NotOperator()",
    "NotGate()",
    "NotPayable(uint256)",
    "DuplicateId(uint256)",
    "InsufficientFunds(uint256)",
    "TransferFailed()",
    "MockRevert()",
    "NotAnvil(uint256)",
    "Error(string)",
)
_ERROR_BY_SELECTOR = {selector(s): s for s in ERRORS}


def decode_error(data: bytes) -> str:
    """Render revert data as `Name(arg, ...)`, or the raw hex if the error is unknown."""
    if len(data) < 4:
        return "revert without data"
    sig = _ERROR_BY_SELECTOR.get(data[:4])
    if sig is None:
        return f"unknown error 0x{data.hex()}"
    name = sig[: sig.index("(")]
    try:
        values = decode(arg_types(sig), data[4:])
    except Exception:  # malformed arguments: show the name and the raw bytes
        return f"{name}(0x{data[4:].hex()})"
    shown = []
    for v in values:
        if isinstance(v, bytes):
            shown.append("0x" + v.hex())
        else:
            shown.append(str(v))
    if name == "WrongStatus" and len(values) == 2:
        shown[1] = Status(int(values[1])).name
    return f"{name}({', '.join(shown)})"


def _revert_data(error: dict[str, Any]) -> bytes | None:
    data = error.get("data")
    if isinstance(data, dict):
        data = data.get("data")
    if isinstance(data, str) and data.startswith("0x"):
        return bytes.fromhex(data[2:])
    message = str(error.get("message", ""))
    if "revert" in message.lower():
        return b""
    return None


class Chain:
    """A JSON-RPC connection. Thread safe: one request at a time."""

    def __init__(self, url: str, timeout: float = 60.0) -> None:
        self.url = url
        self._client = httpx.Client(timeout=timeout)
        self._lock = threading.Lock()
        self._chain_id: int | None = None
        self._id = 0

    def close(self) -> None:
        """Close the HTTP client."""
        self._client.close()

    def rpc(self, method: str, params: Sequence[Any]) -> Any:  # noqa: ANN401
        """One JSON-RPC request. Raises Reverted for reverts, RpcError for other errors."""
        with self._lock:
            self._id += 1
            body = {"jsonrpc": "2.0", "id": self._id, "method": method, "params": list(params)}
            resp = self._client.post(self.url, json=body)
        resp.raise_for_status()
        out = resp.json()
        if "error" in out:
            err = out["error"]
            data = _revert_data(err) if isinstance(err, dict) else None
            if data is not None:
                raise Reverted(data, decode_error(data) if data else str(err.get("message")))
            raise RpcError(f"{method}: {err}")
        return out["result"]

    # ------------------------------------------------------------------ reads

    @property
    def chain_id(self) -> int:
        """eth_chainId, cached."""
        if self._chain_id is None:
            self._chain_id = int(self.rpc("eth_chainId", []), 16)
        return self._chain_id

    def block_number(self) -> int:
        """Latest block number."""
        return int(self.rpc("eth_blockNumber", []), 16)

    def block(self, number: int | str = "latest") -> dict[str, Any]:
        """A block header (no transactions)."""
        tag = hex(number) if isinstance(number, int) else number
        return cast(dict[str, Any], self.rpc("eth_getBlockByNumber", [tag, False]))

    def timestamp(self, number: int | str = "latest") -> int:
        """Timestamp of a block."""
        return int(self.block(number)["timestamp"], 16)

    def call(self, to: str, data: bytes, sender: str | None = None) -> bytes:
        """eth_call at the latest block. Raises Reverted with the decoded error."""
        tx: dict[str, str] = {"to": to, "data": "0x" + data.hex()}
        if sender:
            tx["from"] = sender
        out = self.rpc("eth_call", [tx, "latest"])
        return bytes.fromhex(str(out)[2:])

    def view(self, to: str, signature: str, out_types: Sequence[str], *args: object) -> tuple[Any, ...]:
        """Call a view function and decode its return values."""
        raw = self.call(to, calldata(signature, *args))
        return tuple(decode(list(out_types), raw))

    def logs(
        self, address: str, topics: Sequence[str | None], from_block: int, to_block: int | str = "latest"
    ) -> list[dict[str, Any]]:
        """eth_getLogs for one address."""
        flt = {
            "address": address,
            "topics": list(topics),
            "fromBlock": hex(from_block),
            "toBlock": hex(to_block) if isinstance(to_block, int) else to_block,
        }
        return cast(list[dict[str, Any]], self.rpc("eth_getLogs", [flt]))

    def receipt(self, tx_hash: str) -> dict[str, Any] | None:
        """Transaction receipt, or None if not mined."""
        return cast(dict[str, Any] | None, self.rpc("eth_getTransactionReceipt", [tx_hash]))

    # ------------------------------------------------------------------ writes

    def send(
        self,
        key: str,
        to: str,
        data: bytes,
        gas: int | None = None,
        allow_revert: bool = False,
        timeout: float = 120.0,
    ) -> dict[str, Any]:
        """Sign with `key`, send, wait for the receipt.

        Without `gas`, simulates first and raises Reverted with the decoded error instead of sending a
        transaction that would fail. With `allow_revert`, a mined failed transaction returns its receipt
        (status 0x0) instead of raising: the refusal is then on chain.
        """
        acct = Account.from_key(key)
        sender = acct.address
        if gas is None:
            self.call(to, data, sender=sender)  # raises Reverted with the reason
            est = int(
                self.rpc("eth_estimateGas", [{"from": sender, "to": to, "data": "0x" + data.hex()}]), 16
            )
            # Anvil estimates at the latest block's timestamp; the transaction may run in a later block
            # where a fresh hourly bucket costs more. Keep a margin.
            gas = min(int(est * 1.3) + 30_000, 15_000_000)
        nonce = int(self.rpc("eth_getTransactionCount", [sender, "pending"]), 16)
        base = int(self.block("latest").get("baseFeePerGas", "0x0"), 16)
        prio = 10**9
        tx = {
            "type": 2,
            "chainId": self.chain_id,
            "nonce": nonce,
            "to": bytes.fromhex(addr(to)[2:]),
            "value": 0,
            "data": data,
            "gas": gas,
            "maxPriorityFeePerGas": prio,
            "maxFeePerGas": 2 * base + prio,
        }
        signed = acct.sign_transaction(tx)
        tx_hash = self.rpc("eth_sendRawTransaction", ["0x" + signed.raw_transaction.hex()])
        deadline = time.monotonic() + timeout
        while True:
            rcpt = self.receipt(tx_hash)
            if rcpt is not None:
                break
            if time.monotonic() > deadline:
                raise RpcError(f"no receipt for {tx_hash} after {timeout} s")
            time.sleep(0.05)
        if rcpt["status"] != "0x1" and not allow_revert:
            raise Reverted(b"", f"transaction {tx_hash} reverted", rcpt)
        return rcpt

    # ------------------------------------------------------------------ Anvil only

    def _anvil(self) -> None:
        if self.chain_id != ANVIL_CHAIN_ID:
            raise RpcError(f"Anvil-only call refused on chain {self.chain_id}")

    def snapshot(self) -> str:
        """evm_snapshot (Anvil only)."""
        self._anvil()
        return str(self.rpc("evm_snapshot", []))

    def revert(self, snapshot_id: str) -> None:
        """evm_revert (Anvil only). A snapshot can be reverted to once."""
        self._anvil()
        if self.rpc("evm_revert", [snapshot_id]) is not True:
            raise RpcError(f"evm_revert {snapshot_id} failed")

    def increase_time(self, seconds: int) -> None:
        """evm_increaseTime then evm_mine (Anvil only)."""
        self._anvil()
        self.rpc("evm_increaseTime", [seconds])
        self.rpc("evm_mine", [])

    def set_next_timestamp(self, ts: int) -> None:
        """evm_setNextBlockTimestamp (Anvil only)."""
        self._anvil()
        self.rpc("evm_setNextBlockTimestamp", [ts])


# ---------------------------------------------------------------------- deployment and contracts


@dataclass(frozen=True)
class Deployment:
    """Addresses from deployments/<name>.json (scripts/devnet.sh, Deploy.s.sol)."""

    chain_id: int
    weth: str
    usdc: str
    bridge: str
    config: str
    gate: str
    codec: str
    verifier: str
    council: str
    operator: str
    template_hash: str

    @staticmethod
    def load(path: Path) -> Deployment:
        """Read a deployment JSON."""
        d = json.loads(path.read_text())
        return Deployment(
            chain_id=int(d["chainId"]),
            weth=addr(d["weth"]),
            usdc=addr(d["usdc"]),
            bridge=addr(d["bridge"]),
            config=addr(d["config"]),
            gate=addr(d["gate"]),
            codec=addr(d["codec"]),
            verifier=addr(d["verifier"]),
            council=addr(d["council"]),
            operator=addr(d["operator"]),
            template_hash=str(d["templateHash"]).lower(),
        )

    def token_symbol(self, token: str) -> str:
        """WETH, USDC or the address."""
        return {self.weth: "WETH", self.usdc: "USDC"}.get(addr(token), addr(token))


@dataclass(frozen=True)
class Withdrawal:
    """Mirror of `SekishoGate.Withdrawal`."""

    id: int
    token: str
    amount: int
    recipient: str
    queued_at: int
    unlock_at: int
    config_epoch: int
    status: Status
    verdict: Verdict
    features: Features


@dataclass(frozen=True)
class Epoch:
    """Mirror of `ConfigEpoch`."""

    index: int
    model_id: bytes
    config_hash: bytes
    policy: int
    codec: str
    template_hash: bytes
    verifier: str


def _features(t: Sequence[Any]) -> Features:
    return Features(int(t[0]), int(t[1]), int(t[2]), int(t[3]), int(t[4]), bool(t[5]))


EV_QUEUED = topic(f"Queued(uint256,address,uint256,address,uint64,{FEATURES_T})")
EV_VERDICT = topic("Verdict(uint256,uint8,bytes32,bytes32)")
EV_LOCKED = topic("Locked(uint256,uint64,bytes32)")
EV_RELEASED = topic("Released(uint256,bytes32)")
EV_CANCELLED = topic("Cancelled(uint256)")
EV_PAID_OUT = topic("PaidOut(uint256,address,uint256,address)")


def id_topic(wid: int) -> str:
    """A uint256 indexed topic."""
    return "0x" + wid.to_bytes(32, "big").hex()


def decode_event(log: dict[str, Any]) -> dict[str, Any]:
    """Decode a gate or bridge event into a plain dict with `event`, `id` and its fields."""
    t0 = log["topics"][0]
    data = bytes.fromhex(log["data"][2:])
    wid = int(log["topics"][1], 16) if len(log["topics"]) > 1 else 0
    base = {
        "id": wid,
        "block": int(log["blockNumber"], 16),
        "tx": log["transactionHash"],
        "log_index": int(log["logIndex"], 16),
    }
    if t0 == EV_QUEUED:
        amount, epoch, f = decode(["uint256", "uint64", FEATURES_T], data)
        return {
            **base,
            "event": "Queued",
            "token": addr(log["topics"][2]),
            "recipient": addr(log["topics"][3]),
            "amount": int(amount),
            "config_epoch": int(epoch),
            "features": _features(f),
        }
    if t0 == EV_VERDICT:
        v, route, digest = decode(["uint8", "bytes32", "bytes32"], data)
        return {
            **base,
            "event": "Verdict",
            "verdict": Verdict(int(v)).name,
            "route": bytes32_label(route),
            "digest": "0x" + digest.hex(),
        }
    if t0 == EV_LOCKED:
        unlock, reason = decode(["uint64", "bytes32"], data)
        return {**base, "event": "Locked", "unlock_at": int(unlock), "reason": bytes32_label(reason)}
    if t0 == EV_RELEASED:
        (path,) = decode(["bytes32"], data)
        return {**base, "event": "Released", "path": bytes32_label(path)}
    if t0 == EV_CANCELLED:
        return {**base, "event": "Cancelled"}
    if t0 == EV_PAID_OUT:
        (amount,) = decode(["uint256"], data)
        return {**base, "event": "PaidOut", "token": addr(log["topics"][2]), "amount": int(amount)}
    return {**base, "event": "unknown", "topic": t0}


def receipt_events(receipt: dict[str, Any]) -> list[dict[str, Any]]:
    """Decode the gate and bridge events in a receipt."""
    known = {EV_QUEUED, EV_VERDICT, EV_LOCKED, EV_RELEASED, EV_CANCELLED, EV_PAID_OUT}
    return [decode_event(lg) for lg in receipt.get("logs", []) if lg["topics"] and lg["topics"][0] in known]


class Contracts:
    """Typed calls to the deployed Sekisho stack."""

    def __init__(self, chain: Chain, dep: Deployment) -> None:
        if chain.chain_id != dep.chain_id:
            raise RpcError(f"deployment is for chain {dep.chain_id}, the RPC serves chain {chain.chain_id}")
        self.chain = chain
        self.dep = dep
        self._grace: int | None = None
        self._lock: int | None = None

    # gate views
    def withdrawal_count(self) -> int:
        """Number of withdrawals queued; ids run from 1."""
        return int(self.chain.view(self.dep.gate, "withdrawalCount()", ["uint256"])[0])

    def withdrawal(self, wid: int) -> Withdrawal:
        """getWithdrawal(id). Raises Reverted(UnknownWithdrawal) for an unknown id."""
        (w,) = self.chain.view(self.dep.gate, "getWithdrawal(uint256)", [WITHDRAWAL_T], wid)
        return Withdrawal(
            id=wid,
            token=addr(w[0]),
            amount=int(w[1]),
            recipient=addr(w[2]),
            queued_at=int(w[3]),
            unlock_at=int(w[4]),
            config_epoch=int(w[5]),
            status=Status(int(w[6])),
            verdict=Verdict(int(w[7])),
            features=_features(w[8]),
        )

    def features_of(self, wid: int) -> Features:
        """The features the gate stored at queue time."""
        (f,) = self.chain.view(self.dep.gate, "featuresOf(uint256)", [FEATURES_T], wid)
        return _features(f)

    def status_of(self, wid: int) -> Status:
        """statusOf(id)."""
        return Status(int(self.chain.view(self.dep.gate, "statusOf(uint256)", ["uint8"], wid)[0]))

    def request_of(self, wid: int, v: Verdict) -> list[int]:
        """requestOf(id, v): the T token ids under the withdrawal's epoch codec."""
        (tokens,) = self.chain.view(self.dep.gate, "requestOf(uint256,uint8)", ["uint32[]"], wid, int(v))
        return [int(x) for x in tokens]

    def request_hash_of(self, wid: int, v: Verdict) -> bytes:
        """requestHashOf(id, v)."""
        return bytes(
            self.chain.view(self.dep.gate, "requestHashOf(uint256,uint8)", ["bytes32"], wid, int(v))[0]
        )

    def claim_digest_of(self, wid: int, v: Verdict) -> bytes:
        """claimDigestOf(id, v): the digest a proof must bind."""
        return bytes(
            self.chain.view(self.dep.gate, "claimDigestOf(uint256,uint8)", ["bytes32"], wid, int(v))[0]
        )

    @property
    def grace(self) -> int:
        """GRACE in seconds."""
        if self._grace is None:
            self._grace = int(self.chain.view(self.dep.gate, "GRACE()", ["uint64"])[0])
        return self._grace

    @property
    def lock(self) -> int:
        """LOCK in seconds."""
        if self._lock is None:
            self._lock = int(self.chain.view(self.dep.gate, "LOCK()", ["uint64"])[0])
        return self._lock

    def fast_cap_bps(self) -> int:
        """FAST_CAP_BPS."""
        return int(self.chain.view(self.dep.gate, "FAST_CAP_BPS()", ["uint16"])[0])

    # config
    def current_epoch(self) -> int:
        """SekishoConfig.currentEpoch()."""
        return int(self.chain.view(self.dep.config, "currentEpoch()", ["uint64"])[0])

    def epoch(self, index: int) -> Epoch:
        """SekishoConfig.epoch(index)."""
        (e,) = self.chain.view(self.dep.config, "epoch(uint64)", [EPOCH_T], index)
        return Epoch(index, bytes(e[0]), bytes(e[1]), int(e[2]), addr(e[3]), bytes(e[4]), addr(e[5]))

    def program_vkey(self, verifier: str) -> bytes:
        """ZkVmVerifier.PROGRAM_VKEY(): the aggregation guest's program key the verifier pins."""
        return bytes(self.chain.view(verifier, "PROGRAM_VKEY()", ["bytes32"])[0])

    def verifier_route(self, verifier: str) -> str:
        """IInferenceVerifier.route() as a label ("mock", "sp1-groth16")."""
        return bytes32_label(bytes(self.chain.view(verifier, "route()", ["bytes32"])[0]))

    # tokens
    def balance(self, token: str, holder: str) -> int:
        """ERC-20 balanceOf."""
        return int(self.chain.view(token, "balanceOf(address)", ["uint256"], holder)[0])

    # events
    def events(self, wid: int | None = None, from_block: int = 0) -> list[dict[str, Any]]:
        """Gate events (all, or for one withdrawal), in chain order."""
        topics: list[str | None] = [None] if wid is None else [None, id_topic(wid)]
        logs = self.chain.logs(self.dep.gate, topics, from_block)
        out = [decode_event(lg) for lg in logs]
        return [e for e in out if e["event"] != "unknown"]

    def queued_events(self, from_block: int, to_block: int | str = "latest") -> list[dict[str, Any]]:
        """Queued events in a block range."""
        return [decode_event(lg) for lg in self.chain.logs(self.dep.gate, [EV_QUEUED], from_block, to_block)]

    # gate writes
    def submit_verdict(
        self, key: str, wid: int, v: Verdict, proof: bytes, on_chain_refusal: bool = False
    ) -> dict[str, Any]:
        """submitVerdict(id, v, proof).

        Simulates first and raises Reverted with the decoded reason. With `on_chain_refusal`, a refused
        submission is sent anyway with a fixed gas limit, so the refusal is a mined failed transaction;
        the receipt (status 0x0) is attached to the Reverted error.
        """
        data = calldata("submitVerdict(uint256,uint8,bytes)", wid, int(v), proof)
        try:
            return self.chain.send(key, self.dep.gate, data)
        except Reverted as err:
            if not on_chain_refusal:
                raise
            rcpt = self.chain.send(key, self.dep.gate, data, gas=1_000_000, allow_revert=True)
            raise Reverted(err.data, err.reason, rcpt) from err

    def escalate(self, key: str, wid: int) -> dict[str, Any]:
        """escalate(id): anyone, after GRACE."""
        return self.chain.send(key, self.dep.gate, calldata("escalate(uint256)", wid))

    def finalize(self, key: str, wid: int) -> dict[str, Any]:
        """finalize(id): anyone, at or after unlockAt."""
        return self.chain.send(key, self.dep.gate, calldata("finalize(uint256)", wid))

    def cancel(self, council_key: str, wid: int) -> dict[str, Any]:
        """cancel(id): council only."""
        return self.chain.send(council_key, self.dep.gate, calldata("cancel(uint256)", wid))

    def release_early(self, council_key: str, wid: int) -> dict[str, Any]:
        """releaseEarly(id): council only."""
        return self.chain.send(council_key, self.dep.gate, calldata("releaseEarly(uint256)", wid))

    # bridge
    def finalise_withdrawal(
        self, operator_key: str, token: str, amount: int, recipient: str, l2_tx_hash: bytes
    ) -> dict[str, Any]:
        """MockRollupBridge.finaliseWithdrawal as the operator. Fixed gas: see Chain.send."""
        data = calldata(
            "finaliseWithdrawal(address,uint256,address,bytes32)", token, amount, recipient, l2_tx_hash
        )
        self.chain.call(self.dep.bridge, data, sender=Account.from_key(operator_key).address)
        return self.chain.send(operator_key, self.dep.bridge, data, gas=2_000_000)

    # MockVerifier (Anvil only)
    def arm_mock_verifier(self, key: str, verifier: str, digest: bytes) -> dict[str, Any]:
        """MockVerifier.setExpected(digest): accept exactly this claim digest from now on.

        Refused unless the chain is Anvil and the verifier's route is "mock".
        """
        if self.chain.chain_id != ANVIL_CHAIN_ID:
            raise RpcError(f"MockVerifier is Anvil only; chain {self.chain.chain_id} refused")
        if self.verifier_route(verifier) != "mock":
            raise RpcError(f"verifier {verifier} is not a MockVerifier (route is not mock)")
        return self.chain.send(key, verifier, calldata("setExpected(bytes32)", digest))
