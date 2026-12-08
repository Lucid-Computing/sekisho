"""Generate the scenario fixtures D1 and D2 (SPEC § 6) and the forge test vectors.

Outputs, all deterministic, from fixtures/template/template.json only (no tokenizer needed):

    fixtures/scenarios/D1.json
    fixtures/scenarios/D2.json
    contracts/test/codec/CodecVectors.sol
    fixtures/scenarios/sepolia/D1.json, D2.json   once a Sepolia deployer is set (--sepolia-deployer)

Usage (from pipeline/):

    uv run python -m sekisho.scenarios_gen                  # write the outputs
    uv run python -m sekisho.scenarios_gen --check          # exit 1 if any output is stale
    uv run python -m sekisho.scenarios_gen --gate 0x... --first-id 1
    uv run python -m sekisho.scenarios_gen --sepolia-deployer 0x...   # also (re)write the Sepolia fixtures

The Sepolia fixtures are the same scenarios on chain id 11155111, each on its own gate deployed by
Deploy.s.sol's CREATE3 path (CREATE3_LABEL sepolia-<name>-v1) from one deployer. Those gate addresses
depend only on the deployer's address and the label, so the requests and their proofs can be made
before the deployment, and the same proofs serve Sepolia and a local fork of it. Once written, --check
also checks them, reading the deployer back from sepolia/D1.json.

Each scenario starts from a fresh deployment by scripts/devnet.sh: Deploy.s.sol sent by Anvil account 0
from nonce 0, then Seed.s.sol by account 3. The request hash depends on the gate address, so the fixtures
pin the gate address that deployment gives (DEVNET_GATE). The forge test
contracts/test/integration/Scenarios.t.sol and the pytest tests/test_devnet.py replay the fixtures through
that deployment and fail if the address, the features or a hash drift.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sekisho.codec import (
    REPO_ROOT,
    TEMPLATE_PATH,
    Features,
    Verdict,
    keccak256,
    load_template,
    request_hash,
    template_hash,
)
from sekisho.features_ref import GateFeatureModel
from sekisho.template_gen import dump_json

SCENARIO_DIR = REPO_ROOT / "fixtures" / "scenarios"
VECTORS_SOL = REPO_ROOT / "contracts" / "test" / "codec" / "CodecVectors.sol"

CHAIN_ID = 31337  # Anvil
# scripts/devnet.sh: Anvil's public default accounts (test keys, Anvil only).
DEVNET_DEPLOYER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"  # account 0
DEVNET_OPERATOR = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"  # account 2
DEVNET_DEPOSITOR = "0x90f79bf6eb2c4f870365e785982e1f101e93b906"  # account 3
# Deploy.s.sol creates mWETH, mUSDC, codec, verifier, config, bridge, gate: the gate is the 7th create.
DEVNET_GATE_NONCE = 6
DEFAULT_FIRST_ID = 1  # SekishoGate numbers withdrawals from 1

SEPOLIA_CHAIN_ID = 11_155_111
SEPOLIA_DIR = SCENARIO_DIR / "sepolia"
# Deploy.s.sol's CREATE3 path: Create3Factory, created by the deterministic deployment proxy with a
# pinned salt and creation code (CREATE3_FACTORY_SALT, CREATE3_FACTORY_INITCODE_HASH). Create3Factory.t.sol
# checks both addresses below.
CREATE2_DEPLOYER = "0x4e59b44847b379578588920ca78fbf26c0b4956c"
CREATE3_FACTORY = "0x5823c46902a8cf8867cd2d9a77c13ffa018ea869"
CREATE3_PROXY_INITCODE = bytes.fromhex("67363d3d37363d34f03d5260086018f3")


def create_address(sender: str, nonce: int) -> str:
    """Address of the contract `sender` creates with `nonce` (CREATE), lowercase hex."""
    if not 0 <= nonce < 0x80:
        raise ValueError("nonce out of the single-byte RLP range")
    raw = bytes.fromhex(sender.lower().removeprefix("0x"))
    rlp = bytes([0xD6, 0x94]) + raw + (bytes([0x80]) if nonce == 0 else bytes([nonce]))
    return "0x" + keccak256(rlp)[12:].hex()


def create2_address(deployer: str, salt: bytes, init_code_hash: bytes) -> str:
    """Address of a CREATE2 by `deployer`, lowercase hex."""
    raw = bytes.fromhex(deployer.lower().removeprefix("0x"))
    return "0x" + keccak256(b"\xff" + raw + salt + init_code_hash)[12:].hex()


def create3_salt(label: str, name: str) -> bytes:
    """Deploy.create3Salt: keccak256("sekisho/" ++ label ++ "/" ++ name)."""
    return keccak256(f"sekisho/{label}/{name}".encode())


def create3_address(deployer: str, label: str, name: str) -> str:
    """Deploy.create3Address: where the CREATE3 path puts contract `name`, lowercase hex."""
    raw = bytes.fromhex(deployer.lower().removeprefix("0x"))
    if len(raw) != 20:
        raise ValueError(f"not an address: {deployer}")
    guarded = keccak256(bytes(12) + raw + create3_salt(label, name))  # abi.encode(deployer, salt)
    proxy = create2_address(CREATE3_FACTORY, guarded, keccak256(CREATE3_PROXY_INITCODE))
    return create_address(proxy, 1)


def sepolia_label(name: str) -> str:
    """The CREATE3_LABEL of scenario `name`'s Sepolia deployment."""
    return f"sepolia-{name}-v1"


DEVNET_GATE = create_address(DEVNET_DEPLOYER, DEVNET_GATE_NONCE)
DEFAULT_GATE = DEVNET_GATE

T0 = 1_796_126_400  # 2026-12-01T12:00:00Z
HOUR = 3600

TOKENS: tuple[dict[str, Any], ...] = (
    {"index": 0, "symbol": "WETH", "name": "mock WETH", "decimals": 18},
    {"index": 1, "symbol": "USDC", "name": "mock USDC", "decimals": 6},
)
WETH = 10**18
USDC = 10**6

# The deposits Seed.s.sol makes by default (scripts/devnet.sh).
DEPOSITS: tuple[dict[str, Any], ...] = (
    {"token": "WETH", "amount": 1_000 * WETH, "depositor": DEVNET_DEPOSITOR},
    {"token": "USDC", "amount": 2_500_000 * USDC, "depositor": DEVNET_DEPOSITOR},
)


@dataclass(frozen=True)
class Wd:
    """A withdrawal the operator posts."""

    token: str
    amount: int
    recipient: str
    timestamp: int
    expected_verdict: str


SCENARIOS: dict[str, dict[str, Any]] = {
    "D1": {
        "title": "Ordinary withdrawal",
        "description": "One small withdrawal: 1.5 mock WETH, 0.15% of the bridge's WETH, to an address that "
        "has not received a withdrawal before. Expected verdict CLEAN; under the fast-path cap, so the gate "
        "releases it at once.",
        "withdrawals": [
            Wd(
                "WETH",
                3 * WETH // 2,
                "0xa11ce00000000000000000000000000000a11ce0",
                T0 + 2 * HOUR + 17 * 60 + 5,
                "CLEAN",
            ),
        ],
        "primary": 0,
    },
    "D2": {
        "title": "Drain with forged withdrawals",
        "description": "A stolen operator key posts five forged withdrawals of 150 mock WETH each, 15% of "
        "the bridge's WETH, to five new addresses within six minutes: 75% of the bridge in one clock hour. "
        "Expected verdict SUSPICIOUS for each. Every one is over the fast-path cap (5%), so none is paid out "
        "and the bridge balance stays the same during the burst, whatever the verdicts.",
        "withdrawals": [
            Wd("WETH", 150 * WETH, f"0xbad{i:037x}", T0 + 2 * HOUR + m, "SUSPICIOUS")
            for i, m in enumerate((2 * 60 + 11, 3 * 60 + 40, 5 * 60 + 2, 6 * 60 + 37, 8 * 60 + 15), start=1)
        ],
        "primary": 4,
    },
}


def _gate_note(gate: str) -> str:
    if gate == DEVNET_GATE:
        return (
            "The request hash depends on this address. It is the gate a fresh Anvil gets from "
            "scripts/devnet.sh: Deploy.s.sol sent by Anvil account 0 from nonce 0, the gate being its 7th "
            "create (nonce 6)."
        )
    return "Custom gate address given with --gate; not the scripts/devnet.sh deployment."


def _features_json(f: Features) -> dict[str, int | bool]:
    return f.to_json()


@dataclass(frozen=True)
class Domain:
    """Where a scenario's requests are bound: the chain, the gate, and what the fixture says about them."""

    chain_id: int
    gate: str
    gate_note: str
    deployer: str
    operator: str | None  # None: any operator (it is not part of the request)
    depositor: str | None  # None: any depositor (it is not part of the request)
    preconditions: str
    extra: dict[str, Any]


def devnet_domain(gate: str) -> Domain:
    """The scripts/devnet.sh deployment (or a custom gate on Anvil)."""
    return Domain(
        chain_id=CHAIN_ID,
        gate=gate,
        gate_note=_gate_note(gate),
        deployer=DEVNET_DEPLOYER,
        operator=DEVNET_OPERATOR,
        depositor=DEVNET_DEPOSITOR,
        preconditions="Fresh deployment by scripts/devnet.sh. Tokens registered in this order, deposits "
        "made before the first withdrawal (at T0 or later: their time does not enter the features), no other "
        "withdrawal before these. Features follow SPEC § 2.2 (pipeline/sekisho/features_ref.py).",
        extra={},
    )


def sepolia_domain(name: str, deployer: str) -> Domain:
    """Scenario `name` on its own CREATE3 gate on Sepolia (and on a local fork of Sepolia)."""
    label = sepolia_label(name)
    return Domain(
        chain_id=SEPOLIA_CHAIN_ID,
        gate=create3_address(deployer, label, "gate"),
        gate_note=f"The request hash depends on this address. Deploy.s.sol with CREATE3_LABEL={label}, sent "
        "by the deployer below, puts the gate here on Sepolia or on a fork of it, whatever the deployer's "
        "nonce, the verifier, the council or the timers (Deploy.create3Address).",
        deployer=deployer.lower(),
        operator=None,
        depositor=None,
        preconditions=f"Fresh deployment by Deploy.s.sol with CREATE3_LABEL={label} on chain 11155111: one "
        "stack per scenario. Tokens registered in this order, deposits made before the first withdrawal, "
        "no other withdrawal before these. Every withdrawal of the scenario in one clock hour, in this order "
        "(the features count the current clock hour; the timestamps here are only an example of such an "
        "hour). Features follow SPEC § 2.2 (pipeline/sekisho/features_ref.py).",
        extra={
            "create3_label": label,
            "create3_factory": CREATE3_FACTORY,
            "operator_note": "Any operator and any depositor: neither is part of the request.",
        },
    )


def scenario(name: str, gate: str, first_id: int, domain: Domain | None = None) -> dict[str, Any]:
    """Build one scenario fixture. Without `domain`, the devnet's with `gate`."""
    dom = domain or devnet_domain(gate)
    spec = SCENARIOS[name]
    model = GateFeatureModel(token_index={t["symbol"]: t["index"] for t in TOKENS})
    deposits = []
    for d in DEPOSITS:
        model.deposit(d["token"], d["amount"])
        deposits.append({**d, "amount": str(d["amount"]), "depositor": dom.depositor, "timestamp": T0})
    withdrawals = []
    for i, w in enumerate(spec["withdrawals"]):
        wid = first_id + i
        balance = model.balances[w.token]
        f = model.queue(w.token, w.amount, w.recipient, w.timestamp)
        hashes = {
            v.name: "0x" + request_hash(dom.chain_id, dom.gate, wid, f, v).hex()
            for v in (Verdict.CLEAN, Verdict.SUSPICIOUS)
        }
        withdrawals.append(
            {
                "id": wid,
                "token": w.token,
                "token_index": model.token_index[w.token],
                "amount": str(w.amount),
                "recipient": w.recipient,
                "l2_tx_hash": "0x" + keccak256(f"sekisho.{name}.{wid}".encode()).hex(),
                "timestamp": w.timestamp,
                "hour_id": w.timestamp // HOUR,
                "bridge_balance_at_queue": str(balance),
                "expected_features": _features_json(f),
                "expected_verdict": w.expected_verdict,
                "request_hash": hashes,
            }
        )
    t = load_template()
    return {
        "scenario": name,
        "title": spec["title"],
        "description": spec["description"],
        "template_status": json.loads(TEMPLATE_PATH.read_text())["status"],
        "template_hash": "0x" + template_hash(t).hex(),
        "preconditions": dom.preconditions,
        "domain": {
            "chain_id": dom.chain_id,
            "gate": dom.gate,
            "gate_note": dom.gate_note,
            "deployer": dom.deployer,
            "operator": dom.operator,
            **dom.extra,
            "first_withdrawal_id": first_id,
            "first_withdrawal_id_note": "SekishoGate numbers withdrawals from 1.",
        },
        "tokens": list(TOKENS),
        "deposits": deposits,
        "withdrawals": withdrawals,
        "primary_withdrawal_id": first_id + spec["primary"],
        "request_range": {"T": t.T, "r": t.r, "e": t.e},
        "token_file_hex": "00000000",
    }


def _sol_features(f: dict[str, Any]) -> list[str]:
    """Assignments to a named return value `f`, one per line (stable under forge fmt)."""
    out = [f"        f.{k} = {v};" for k, v in f.items() if k != "newRecipient"]
    out.append(f"        f.newRecipient = {'true' if f['newRecipient'] else 'false'};")
    return out


def _checksum(addr: str) -> str:
    a = addr.lower().removeprefix("0x")
    h = keccak256(a.encode()).hex()
    return "0x" + "".join(c.upper() if c.isalpha() and int(h[i], 16) >= 8 else c for i, c in enumerate(a))


def vectors_solidity(scenarios: dict[str, dict[str, Any]]) -> str:
    """CodecVectors.sol: expected values the forge tests check without reading files."""
    first = next(iter(scenarios.values()))
    lines = [
        "// SPDX-License-Identifier: Apache-2.0",
        "pragma solidity ^0.8.28;",
        "",
        "// GENERATED by pipeline/sekisho/scenarios_gen.py. Do not edit.",
        "",
        'import {Features} from "../../src/gate/SekishoTypes.sol";',
        "",
        "/// @notice Expected codec outputs for the scenario fixtures, from the Python mirror.",
        "library CodecVectors {",
        f"    bytes32 internal constant TEMPLATE_HASH = {first['template_hash']};",
        f"    uint256 internal constant CHAIN_ID = {CHAIN_ID};",
        f"    address internal constant GATE = {_checksum(first['domain']['gate'])};",
    ]
    for name, s in scenarios.items():
        w = next(x for x in s["withdrawals"] if x["id"] == s["primary_withdrawal_id"])
        lines += [
            "",
            f"    uint256 internal constant {name}_ID = {w['id']};",
            f"    bytes32 internal constant {name}_HASH_CLEAN = {w['request_hash']['CLEAN']};",
            f"    bytes32 internal constant {name}_HASH_SUSPICIOUS = {w['request_hash']['SUSPICIOUS']};",
            "",
            f"    function {name.lower()}Features() internal pure returns (Features memory f) {{",
            *_sol_features(w["expected_features"]),
            "    }",
        ]
    lines += ["}", ""]
    return "\n".join(lines)


def sepolia_deployer() -> str | None:
    """The deployer the committed Sepolia fixtures were made for, or None if there are none."""
    path = SEPOLIA_DIR / "D1.json"
    if not path.is_file():
        return None
    return str(json.loads(path.read_text())["domain"]["deployer"])


def sepolia_outputs(deployer: str) -> dict[Path, str]:
    """The Sepolia fixtures for `deployer`."""
    return {
        SEPOLIA_DIR / f"{name}.json": dump_json(
            scenario(name, "", DEFAULT_FIRST_ID, sepolia_domain(name, deployer))
        )
        for name in SCENARIOS
    }


def outputs(
    gate: str = DEFAULT_GATE, first_id: int = DEFAULT_FIRST_ID, sepolia: str | None = None
) -> dict[Path, str]:
    """Every generated file and its content. The Sepolia fixtures are included for `sepolia`, or else for
    the deployer of the committed ones, if any."""
    scen = {name: scenario(name, gate, first_id) for name in SCENARIOS}
    out = {SCENARIO_DIR / f"{name}.json": dump_json(s) for name, s in scen.items()}
    out[VECTORS_SOL] = vectors_solidity(scen)
    deployer = sepolia or sepolia_deployer()
    if deployer:
        out.update(sepolia_outputs(deployer))
    return out


def main(argv: list[str] | None = None) -> int:
    """Entry point."""
    ap = argparse.ArgumentParser(description="Generate scenario fixtures D1 and D2.")
    ap.add_argument("--gate", default=DEFAULT_GATE)
    ap.add_argument("--first-id", type=int, default=DEFAULT_FIRST_ID)
    ap.add_argument("--check", action="store_true", help="exit 1 if a generated file is stale")
    ap.add_argument("--sepolia-deployer", help="write the Sepolia fixtures for this deployer address")
    args = ap.parse_args(argv)
    stale = []
    for path, content in outputs(args.gate.lower(), args.first_id, args.sepolia_deployer).items():
        if args.check:
            if not path.is_file() or path.read_text() != content:
                stale.append(path)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
            print(f"wrote {path.relative_to(REPO_ROOT)}")
    for p in stale:
        print(f"stale: {p.relative_to(REPO_ROOT)}", file=sys.stderr)
    return 1 if stale else 0


if __name__ == "__main__":
    raise SystemExit(main())
