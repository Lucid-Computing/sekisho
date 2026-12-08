"""Cross-check against a live devnet. SPEC § 3 (read features from the chain) and § 7 (Codec row).

scripts/devnet.sh starts Anvil, deploys the stack with the real PromptCodec and seeds deposits. The tests
then queue withdrawals through the bridge as the operator, read the features the gate stored, and check
that the gate's `requestOf`, `requestHashOf` and `claimDigestOf`, and the codec's `requestFile`, equal
`sekisho.codec` byte for byte. They also replay the scenario fixtures D1 and D2 at their timestamps and
check the stored features and both request hashes against the fixture files.

Needs forge, anvil and cast (Foundry). Like the differential test, it fails without them unless
SEKISHO_SKIP_DIFFERENTIAL=1.
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from conftest import ARGS_SIG, Rpc, _free_port, _tool, selector

from sekisho import codec
from sekisho.codec import REPO_ROOT, Features, Verdict, keccak256
from sekisho.scenarios_gen import DEVNET_GATE, DEVNET_OPERATOR, SCENARIO_DIR, T0

DEVNET_SH = REPO_ROOT / "scripts" / "devnet.sh"
CLAIM_TAG = keccak256(b"sekisho.claim.v1")
VERDICTS = (Verdict.CLEAN, Verdict.SUSPICIOUS)


def _word(x: int | str | bytes | bool) -> bytes:
    if isinstance(x, bytes):
        assert len(x) == 32
        return x
    if isinstance(x, str):
        return int(x, 16).to_bytes(32, "big")
    return int(x).to_bytes(32, "big")


def _calldata(signature: str, *args: int | str | bytes | bool) -> str:
    return "0x" + (selector(signature) + b"".join(_word(a) for a in args)).hex()


def _words(data: bytes) -> list[int]:
    return [int.from_bytes(data[i : i + 32], "big") for i in range(0, len(data), 32)]


@dataclass
class Devnet:
    """A running devnet and its deployment JSON."""

    rpc: Rpc
    dep: dict[str, Any]

    def call(self, to: str, signature: str, *args: int | str | bytes | bool) -> bytes:
        """eth_call and return the raw result."""
        out = self.rpc.call("eth_call", [{"to": to, "data": _calldata(signature, *args)}, "latest"])
        return bytes.fromhex(str(out)[2:])

    def send(self, sender: str, to: str, signature: str, *args: int | str | bytes | bool) -> dict[str, Any]:
        """Send a transaction from an unlocked Anvil account and wait for its receipt.

        The gas limit is fixed: Anvil estimates at the latest block's timestamp, but the transaction may
        run at a later one set by evm_setNextBlockTimestamp, where fresh hourly buckets cost more.
        """
        tx = self.rpc.call(
            "eth_sendTransaction",
            [{"from": sender, "to": to, "data": _calldata(signature, *args), "gas": hex(2_000_000)}],
        )
        for _ in range(200):
            receipt: dict[str, Any] | None = self.rpc.call("eth_getTransactionReceipt", [tx])
            if receipt is not None:
                assert receipt["status"] == "0x1", receipt
                return receipt
            time.sleep(0.02)
        raise AssertionError("no receipt")

    def features(self, wid: int) -> Features:
        """The features the gate stored for withdrawal `wid`."""
        w = _words(self.call(self.dep["gate"], "featuresOf(uint256)", wid))
        return Features(w[0], w[1], w[2], w[3], w[4], bool(w[5]))

    def withdrawal_count(self) -> int:
        """Number of withdrawals the gate has queued."""
        return _words(self.call(self.dep["gate"], "withdrawalCount()"))[0]

    def epoch0(self) -> list[int]:
        """SekishoConfig epoch 0: modelId, configHash, policy, codec, templateHash, verifier."""
        return _words(self.call(self.dep["config"], "epoch(uint64)", 0))

    def queue(self, token: str, amount: int, recipient: str, l2_tx_hash: bytes, timestamp: int) -> int:
        """Post a withdrawal as the operator in a block at `timestamp`; return its id."""
        self.rpc.call("evm_setNextBlockTimestamp", [timestamp])
        receipt = self.send(
            self.dep["operator"],
            self.dep["bridge"],
            "finaliseWithdrawal(address,uint256,address,bytes32)",
            token,
            amount,
            recipient,
            l2_tx_hash,
        )
        block = self.rpc.call("eth_getBlockByNumber", [receipt["blockNumber"], False])
        assert int(block["timestamp"], 16) == timestamp
        return self.withdrawal_count()

    def balance(self, token: str, holder: str) -> int:
        """ERC-20 balance."""
        return _words(self.call(token, "balanceOf(address)", holder))[0]


@pytest.fixture(scope="module")
def devnet() -> Iterator[Devnet]:
    """Run scripts/devnet.sh detached on a free port, genesis at the scenarios' T0."""
    if None in (_tool("forge"), _tool("anvil"), _tool("cast")):
        if os.environ.get("SEKISHO_SKIP_DIFFERENTIAL") == "1":
            pytest.skip("Foundry not found and SEKISHO_SKIP_DIFFERENTIAL=1")
        pytest.fail("forge, anvil and cast are required for the devnet test (Foundry in ~/.foundry/bin)")
    port = _free_port()
    name = f"pytest-{port}"
    env = {
        **os.environ,
        "PATH": f"{Path.home() / '.foundry' / 'bin'}{os.pathsep}{os.environ.get('PATH', '')}",
        "ANVIL_PORT": str(port),
        "ANVIL_TIMESTAMP": str(T0),
        "DEVNET_DETACH": "1",
        "DEVNET_NAME": name,
    }
    for key in (
        "CODEC",
        "LOCK_SECONDS",
        "GRACE_SECONDS",
        "CONFIG_DELAY_SECONDS",
        "FAST_CAP_BPS",
        "DEPLOYMENTS_OUT",
    ):
        env.pop(key, None)
    proc = subprocess.run(["bash", str(DEVNET_SH)], env=env, capture_output=True, text=True, timeout=600)
    m = re.search(r"anvil left running, pid (\d+)", proc.stdout)
    pid = int(m.group(1)) if m else None
    out_json = REPO_ROOT / "deployments" / f"{name}.json"
    try:
        if proc.returncode != 0 or pid is None:
            pytest.fail(f"devnet.sh failed ({proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
        dep: dict[str, Any] = json.loads(out_json.read_text())
        dep = {k: (v.lower() if isinstance(v, str) else v) for k, v in dep.items()}
        yield Devnet(Rpc(f"http://127.0.0.1:{port}"), dep)
    finally:
        out_json.unlink(missing_ok=True)
        if pid is not None:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


@pytest.fixture
def fresh(devnet: Devnet) -> Iterator[Devnet]:
    """The devnet as devnet.sh left it; changes are reverted after the test."""
    snap = devnet.rpc.call("evm_snapshot", [])
    try:
        yield devnet
    finally:
        assert devnet.rpc.call("evm_revert", [snap]) is True


def _check_against_codec(net: Devnet, wid: int) -> Features:
    """Compare everything the chain builds for `wid` with sekisho.codec. Return the stored features."""
    gate = net.dep["gate"]
    f = net.features(wid)  # read from the chain, never recomputed
    e0 = net.epoch0()
    model_id, config_hash, policy = e0[0], e0[1], e0[2]
    for v in VERDICTS:
        tokens, r, e = codec.request_tokens(31337, gate, wid, f, v)
        data = net.call(gate, "requestOf(uint256,uint8)", wid, int(v))
        w = _words(data)
        assert w[0] == 0x20
        assert w[1] == len(tokens)
        assert w[2 : 2 + w[1]] == tokens, f"requestOf differs from codec.py for id {wid}, {v.name}"

        file_py = codec.request_file_bytes(31337, gate, wid, f, v)
        raw = net.call(net.dep["codec"], f"requestFile{ARGS_SIG}", 31337, gate, wid, *f.as_tuple(), int(v))
        n = int.from_bytes(raw[32:64], "big")
        assert n == len(file_py) == 4 * (len(tokens) + 2)
        assert raw[64 : 64 + n] == file_py, "request file bytes differ"
        assert file_py[-8:] == r.to_bytes(4, "little") + e.to_bytes(4, "little")

        rh = net.call(gate, "requestHashOf(uint256,uint8)", wid, int(v))
        assert rh == codec.request_hash(31337, gate, wid, f, v) == keccak256(file_py)
        digest = net.call(gate, "claimDigestOf(uint256,uint8)", wid, int(v))
        want = keccak256(CLAIM_TAG + _word(model_id) + _word(config_hash) + rh + _word(policy))
        assert digest == want
    return f


def test_devnet_is_the_fixture_deployment(devnet: Devnet) -> None:
    dep = devnet.dep
    assert dep["chainId"] == 31337
    assert dep["gate"] == DEVNET_GATE
    assert dep["operator"] == DEVNET_OPERATOR
    th = codec.template_hash()
    assert dep["templateHash"] == "0x" + th.hex()
    assert devnet.call(dep["codec"], "templateHash()") == th
    e0 = devnet.epoch0()
    assert e0[2] == 1, "policy: exact match"
    assert e0[3] == int(dep["codec"], 16)
    assert e0[4] == int.from_bytes(th, "big"), "epoch 0 pins the real codec's template hash"
    for name in ("D1", "D2"):
        s = json.loads((SCENARIO_DIR / f"{name}.json").read_text())
        assert s["domain"]["gate"] == dep["gate"]
        assert s["domain"]["chain_id"] == dep["chainId"]
        assert s["template_hash"] == "0x" + th.hex()


@pytest.mark.parametrize("name", ["D1", "D2"])
def test_scenario_replays_on_devnet(fresh: Devnet, name: str) -> None:
    s = json.loads((SCENARIO_DIR / f"{name}.json").read_text())
    tokens = {"WETH": fresh.dep["weth"], "USDC": fresh.dep["usdc"]}
    assert fresh.withdrawal_count() == 0
    for d in s["deposits"]:
        assert fresh.balance(tokens[d["token"]], fresh.dep["bridge"]) == int(d["amount"])
    for w in s["withdrawals"]:
        token = tokens[w["token"]]
        assert fresh.balance(token, fresh.dep["bridge"]) == int(w["bridge_balance_at_queue"])
        wid = fresh.queue(
            token, int(w["amount"]), w["recipient"], bytes.fromhex(w["l2_tx_hash"][2:]), w["timestamp"]
        )
        assert wid == w["id"]
        f = _check_against_codec(fresh, wid)
        assert f == Features.from_json(w["expected_features"])
        for v in VERDICTS:
            rh = fresh.call(fresh.dep["gate"], "requestHashOf(uint256,uint8)", wid, int(v))
            assert "0x" + rh.hex() == w["request_hash"][v.name]


def test_any_withdrawal_matches_codec(fresh: Devnet) -> None:
    """Withdrawals the fixtures do not cover: both tokens, odd amounts, repeat recipient, later hours."""
    weth, usdc = fresh.dep["weth"], fresh.dep["usdc"]
    alice = "0x00000000000000000000000000000000000a11ce"
    posts = [
        (usdc, 12_345_678_901, alice, T0 + 5 * 3600 + 59 * 60 + 59),
        (weth, 7 * 10**17 + 3, alice, T0 + 6 * 3600 + 1),
        (usdc, 1, "0x000000000000000000000000000000000000b0b0", T0 + 6 * 3600 + 2),
        (weth, 999 * 10**18, "0x000000000000000000000000000000000000ca7e", T0 + 30 * 3600),
    ]
    seen = []
    for i, (token, amount, to, ts) in enumerate(posts):
        wid = fresh.queue(token, amount, to, keccak256(f"pytest.{i}".encode()), ts)
        seen.append(_check_against_codec(fresh, wid))
    assert seen[0].token_index == 1 and seen[1].token_index == 0
    assert seen[1].new_recipient is False, "alice's second withdrawal"
    assert seen[2].count_1h == 2, "two withdrawals in hour T0+6h"
    assert seen[3].amount_bps == 9_990
