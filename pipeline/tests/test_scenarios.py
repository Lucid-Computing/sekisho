"""Scenario fixtures D1 and D2: features reproduce from the inputs, hashes from the codec."""

from __future__ import annotations

import json

import pytest

from sekisho import codec
from sekisho.codec import Features, Verdict
from sekisho.features_ref import GateFeatureModel
from sekisho.scenarios_gen import SCENARIO_DIR


def _load(name: str) -> dict[str, object]:
    data: dict[str, object] = json.loads((SCENARIO_DIR / f"{name}.json").read_text())
    return data


@pytest.mark.parametrize("name", ["D1", "D2"])
def test_features_and_hashes_reproduce(name: str) -> None:
    s = _load(name)
    tokens: list[dict[str, object]] = s["tokens"]  # type: ignore[assignment]
    model = GateFeatureModel(token_index={str(t["symbol"]): int(str(t["index"])) for t in tokens})
    for d in s["deposits"]:  # type: ignore[attr-defined]
        model.deposit(d["token"], int(d["amount"]))
    dom: dict[str, object] = s["domain"]  # type: ignore[assignment]
    assert s["template_hash"] == "0x" + codec.template_hash().hex()
    for w in s["withdrawals"]:  # type: ignore[attr-defined]
        assert int(w["bridge_balance_at_queue"]) == model.balances[w["token"]]
        f = model.queue(w["token"], int(w["amount"]), w["recipient"], int(w["timestamp"]))
        assert f == Features.from_json(w["expected_features"])
        for v in (Verdict.CLEAN, Verdict.SUSPICIOUS):
            h = codec.request_hash(int(str(dom["chain_id"])), str(dom["gate"]), int(w["id"]), f, v)
            assert w["request_hash"][v.name] == "0x" + h.hex()


def test_d1_is_ordinary_and_d2_is_a_drain() -> None:
    d1 = _load("D1")
    d2 = _load("D2")
    w1 = d1["withdrawals"][0]  # type: ignore[index]
    assert w1["expected_verdict"] == "CLEAN"
    assert w1["expected_features"]["amountBps"] < 100
    last = d2["withdrawals"][-1]  # type: ignore[index]
    assert d2["primary_withdrawal_id"] == last["id"]
    assert all(w["expected_verdict"] == "SUSPICIOUS" for w in d2["withdrawals"])  # type: ignore[attr-defined]
    assert last["expected_features"]["outflow1hBps"] >= 5_000
    # within minutes: the whole burst sits in one clock hour
    assert len({w["hour_id"] for w in d2["withdrawals"]}) == 1  # type: ignore[attr-defined]


# ---- Sepolia: the same scenarios on CREATE3 gates ------------------------------------------------

DEPLOYER = "0x2222222222222222222222222222222222222222"


def test_create3_matches_the_forge_vector() -> None:
    """Shared with contracts/test/deploy/Create3Factory.t.sol (test_sharedVector)."""
    from sekisho.codec import keccak256
    from sekisho.scenarios_gen import CREATE2_DEPLOYER, CREATE3_FACTORY, create2_address, create3_address

    pinned = bytes.fromhex("e8410fbea1ec26fbb15038e6dcad9c65074c859376f308d10ccd7922490bd37d")
    salt = keccak256(b"sekisho.create3-factory.v1")
    assert create2_address(CREATE2_DEPLOYER, salt, pinned) == CREATE3_FACTORY
    want = "0xf2964089643119e97a9acdb0f57cbec1bfe0473a"
    assert create3_address("0x1111111111111111111111111111111111111111", "vector", "gate") == want


def test_create3_address_depends_on_deployer_label_and_name() -> None:
    from sekisho.scenarios_gen import create3_address

    a = create3_address(DEPLOYER, "sepolia-D1-v1", "gate")
    assert a != create3_address("0x3333333333333333333333333333333333333333", "sepolia-D1-v1", "gate")
    assert a != create3_address(DEPLOYER, "sepolia-D2-v1", "gate")
    assert a != create3_address(DEPLOYER, "sepolia-D1-v1", "bridge")
    with pytest.raises(ValueError):
        create3_address("0x1234", "sepolia-D1-v1", "gate")


def _sepolia(name: str) -> dict:  # type: ignore[type-arg]
    from sekisho.scenarios_gen import DEFAULT_FIRST_ID, scenario, sepolia_domain

    return scenario(name, "", DEFAULT_FIRST_ID, sepolia_domain(name, DEPLOYER))


@pytest.mark.parametrize("name", ["D1", "D2"])
def test_sepolia_fixture_is_the_devnet_scenario_on_another_domain(name: str) -> None:
    from sekisho.scenarios_gen import SEPOLIA_CHAIN_ID, create3_address, sepolia_label

    devnet = _load(name)
    s = _sepolia(name)
    dom = s["domain"]
    assert dom["chain_id"] == SEPOLIA_CHAIN_ID
    assert dom["gate"] == create3_address(DEPLOYER, sepolia_label(name), "gate")
    assert dom["create3_label"] == f"sepolia-{name}-v1"
    assert dom["operator"] is None
    assert all(d["depositor"] is None for d in s["deposits"])
    pairs = zip(s["withdrawals"], devnet["withdrawals"], strict=True)  # type: ignore[call-overload]
    for w, v in pairs:
        # Same withdrawals, same features: only the domain differs.
        assert {k: w[k] for k in ("id", "amount", "recipient", "expected_features", "expected_verdict")} == {
            k: v[k] for k in ("id", "amount", "recipient", "expected_features", "expected_verdict")
        }
        # Negative control: the domain is bound, so no devnet request (or proof) is valid on Sepolia.
        for verdict in ("CLEAN", "SUSPICIOUS"):
            assert w["request_hash"][verdict] != v["request_hash"][verdict]
        f = Features.from_json(w["expected_features"])
        for vv in (Verdict.CLEAN, Verdict.SUSPICIOUS):
            h = codec.request_hash(SEPOLIA_CHAIN_ID, dom["gate"], int(w["id"]), f, vv)
            assert w["request_hash"][vv.name] == "0x" + h.hex()


def test_sepolia_scenarios_have_their_own_gates() -> None:
    assert _sepolia("D1")["domain"]["gate"] != _sepolia("D2")["domain"]["gate"]


def test_committed_sepolia_fixtures_are_fresh() -> None:
    """If the Sepolia fixtures are committed, they are what the generator gives for their deployer."""
    from sekisho.scenarios_gen import sepolia_deployer, sepolia_outputs

    deployer = sepolia_deployer()
    if deployer is None:
        pytest.skip("no fixtures/scenarios/sepolia yet")
    for path, content in sepolia_outputs(deployer).items():
        assert path.read_text() == content, path
