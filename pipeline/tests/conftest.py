"""Shared fixtures: a local Anvil node with PromptCodec deployed, for the differential test."""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import time
import urllib.request
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from sekisho.codec import REPO_ROOT, keccak256

CONTRACTS = REPO_ROOT / "contracts"
FEATURES_SIG = "(uint16,uint32,uint32,uint32,uint16,bool)"
ARGS_SIG = f"(uint256,address,uint256,{FEATURES_SIG},uint8)"


def selector(signature: str) -> bytes:
    """First four bytes of keccak256(signature)."""
    return keccak256(signature.encode())[:4]


def _tool(name: str) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    candidate = Path.home() / ".foundry" / "bin" / name
    return str(candidate) if candidate.is_file() else None


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@dataclass
class Rpc:
    """Minimal JSON-RPC client for Anvil."""

    url: str
    address: str = ""

    def batch(self, calls: list[tuple[str, list[Any]]]) -> list[dict[str, Any]]:
        """Send a JSON-RPC batch and return responses in request order."""
        body = [{"jsonrpc": "2.0", "id": i, "method": m, "params": p} for i, (m, p) in enumerate(calls)]
        req = urllib.request.Request(
            self.url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            out: list[dict[str, Any]] = json.loads(resp.read())
        return sorted(out, key=lambda r: int(r["id"]))

    def call(self, method: str, params: list[Any]) -> Any:  # noqa: ANN401
        """Send one request; raise on error."""
        r = self.batch([(method, params)])[0]
        if "error" in r:
            raise RuntimeError(r["error"])
        return r["result"]

    def eth_calls(self, datas: list[bytes]) -> list[dict[str, Any]]:
        """eth_call PromptCodec with each calldata, in batches."""
        out: list[dict[str, Any]] = []
        for i in range(0, len(datas), 500):
            chunk = datas[i : i + 500]
            out += self.batch(
                [("eth_call", [{"to": self.address, "data": "0x" + d.hex()}, "latest"]) for d in chunk]
            )
        return out


@pytest.fixture(scope="session")
def codec_rpc(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Rpc]:
    """Build PromptCodec with forge into a private out dir, start Anvil, deploy it."""
    forge, anvil = _tool("forge"), _tool("anvil")
    if forge is None or anvil is None:
        if os.environ.get("SEKISHO_SKIP_DIFFERENTIAL") == "1":
            pytest.skip("forge or anvil not found and SEKISHO_SKIP_DIFFERENTIAL=1")
        pytest.fail("forge and anvil are required for the differential test (Foundry in ~/.foundry/bin)")
    tmp = tmp_path_factory.mktemp("forge")
    # Build only the codec and its imports, into a private out dir, so other contracts in progress and
    # other builds running at the same time do not interfere.
    subprocess.run(
        [
            forge,
            "build",
            "src/gate/PromptCodec.sol",
            "--out",
            str(tmp / "out"),
            "--cache-path",
            str(tmp / "cache"),
        ],
        cwd=CONTRACTS,
        check=True,
        capture_output=True,
    )
    art = json.loads((tmp / "out" / "PromptCodec.sol" / "PromptCodec.json").read_text())
    bytecode: str = art["bytecode"]["object"]

    port = _free_port()
    proc = subprocess.Popen(
        [anvil, "--port", str(port), "--host", "127.0.0.1"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    rpc = Rpc(f"http://127.0.0.1:{port}")
    try:
        for _ in range(100):
            try:
                rpc.call("eth_chainId", [])
                break
            except OSError:
                time.sleep(0.1)
        else:
            pytest.fail("anvil did not start")
        sender = rpc.call("eth_accounts", [])[0]
        tx = rpc.call("eth_sendTransaction", [{"from": sender, "data": bytecode, "gas": hex(10_000_000)}])
        receipt = None
        for _ in range(100):
            receipt = rpc.call("eth_getTransactionReceipt", [tx])
            if receipt is not None:
                break
            time.sleep(0.05)
        assert receipt is not None
        assert receipt["status"] == "0x1"
        rpc.address = receipt["contractAddress"]
        yield rpc
    finally:
        proc.terminate()
        proc.wait(timeout=10)
