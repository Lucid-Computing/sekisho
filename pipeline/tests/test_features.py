"""features.py: read stored features, cross-check the requests, claim digest and configHash (SPEC § 3).

Also holds FakeContracts, an in-memory stand-in for sekisho.chain.Contracts that builds every view with
codec.py, used by the other unit tests (test_watch, test_keeper, test_submit, test_prove). The same
code runs against a real devnet in test_e2e.py.
"""

from __future__ import annotations

import json
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from sekisho import codec, features
from sekisho.chain import Epoch, Reverted, Status, Withdrawal
from sekisho.claim import claim_digest
from sekisho.codec import Features, Verdict, keccak256
from sekisho.features import CrossCheckError
from sekisho.scenarios_gen import DEVNET_GATE, SCENARIO_DIR, T0

WETH = "0x5fbdb2315678afecb367f032d93f642f64180aa3"
D1 = json.loads((SCENARIO_DIR / "D1.json").read_text())
D2 = json.loads((SCENARIO_DIR / "D2.json").read_text())
D1_FEATURES = Features.from_json(D1["withdrawals"][0]["expected_features"])
MODEL_ID = bytes.fromhex("11" * 32)
CONFIG_HASH = bytes.fromhex("22" * 32)


class FakeChain:
    """Time and blocks."""

    def __init__(self, chain_id: int) -> None:
        self.chain_id = chain_id
        self.now = T0 + 10_000
        self.head = 10

    def timestamp(self, number: int | str = "latest") -> int:
        return self.now

    def block_number(self) -> int:
        return self.head


def _receipt(n: int) -> dict[str, Any]:
    return {
        "transactionHash": "0x" + f"{n:064x}",
        "blockNumber": hex(100 + n),
        "gasUsed": hex(50_000 + n),
        "logs": [],
    }


class FakeContracts:
    """In-memory Contracts: views built with codec.py, writes that follow the gate's state machine."""

    def __init__(self, route: str = "mock", chain_id: int = 31337) -> None:
        self.chain = FakeChain(chain_id)
        self.dep = SimpleNamespace(
            gate=DEVNET_GATE,
            weth=WETH,
            usdc="0x" + "e" * 40,
            bridge="0x" + "b" * 40,
            token_symbol=lambda t: "WETH",
        )
        self.route = route
        self.grace = 3600
        self.lock = 7 * 86400
        self.epoch0 = Epoch(
            0, MODEL_ID, CONFIG_HASH, 1, "0x" + "c" * 40, codec.template_hash(), "0x" + "f" * 40
        )
        self.ws: dict[int, Withdrawal] = {}
        self.event_features: dict[int, Features] = {}
        self.bad_request: tuple[int, Verdict] | None = None
        self.bad_hash: tuple[int, Verdict] | None = None
        self.bad_digest: tuple[int, Verdict] | None = None
        self.armed: bytes | None = None
        self.submitted: list[tuple[int, Verdict, bytes]] = []
        self.calls: list[tuple[str, int]] = []
        self.queued_log: list[tuple[int, int]] = []  # (block, id)
        self._n = 0

    # setup
    def add(self, f: Features, status: Status = Status.PENDING, queued_at: int | None = None) -> int:
        wid = len(self.ws) + 1
        q = self.chain.now if queued_at is None else queued_at
        self.ws[wid] = Withdrawal(wid, WETH, 10**18, "0x" + "a" * 40, q, 0, 0, status, Verdict.NONE, f)
        self.queued_log.append((self.chain.head, wid))
        return wid

    def _rcpt(self) -> dict[str, Any]:
        self._n += 1
        return _receipt(self._n)

    # views
    def withdrawal_count(self) -> int:
        return len(self.ws)

    def withdrawal(self, wid: int) -> Withdrawal:
        if wid not in self.ws:
            raise Reverted(b"", f"UnknownWithdrawal({wid})")
        return self.ws[wid]

    def features_of(self, wid: int) -> Features:
        return self.withdrawal(wid).features

    def status_of(self, wid: int) -> Status:
        return self.ws[wid].status if wid in self.ws else Status.NONE

    def events(self, wid: int | None = None, from_block: int = 0) -> list[dict[str, Any]]:
        if wid is None or wid not in self.ws:
            return []
        f = self.event_features.get(wid, self.ws[wid].features)
        return [{"event": "Queued", "id": wid, "block": 5, "tx": "0x" + "0" * 64, "features": f}]

    def queued_events(self, from_block: int, to_block: int | str = "latest") -> list[dict[str, Any]]:
        top = self.chain.head if to_block == "latest" else int(to_block)
        return [{"event": "Queued", "id": i} for b, i in self.queued_log if from_block <= b <= top]

    def epoch(self, index: int) -> Epoch:
        return self.epoch0

    def current_epoch(self) -> int:
        return 0

    def verifier_route(self, verifier: str) -> str:
        return self.route

    def program_vkey(self, verifier: str) -> bytes:
        return bytes.fromhex("5a" * 32)

    def request_of(self, wid: int, v: Verdict) -> list[int]:
        tokens, _, _ = codec.request_tokens(self.chain.chain_id, self.dep.gate, wid, self.ws[wid].features, v)
        out = list(tokens)
        if self.bad_request == (wid, v):
            out[-1] += 1
        return out

    def request_hash_of(self, wid: int, v: Verdict) -> bytes:
        rh = codec.request_hash(self.chain.chain_id, self.dep.gate, wid, self.ws[wid].features, v)
        return keccak256(rh) if self.bad_hash == (wid, v) else rh

    def claim_digest_of(self, wid: int, v: Verdict) -> bytes:
        e = self.epoch0
        rh = codec.request_hash(self.chain.chain_id, self.dep.gate, wid, self.ws[wid].features, v)
        d = claim_digest(e.model_id, e.config_hash, rh, e.policy)
        return keccak256(d) if self.bad_digest == (wid, v) else d

    # writes
    def arm_mock_verifier(self, key: str, verifier: str, digest: bytes) -> dict[str, Any]:
        self.armed = digest
        return self._rcpt()

    def submit_verdict(
        self, key: str, wid: int, v: Verdict, proof: bytes, on_chain_refusal: bool = False
    ) -> dict[str, Any]:
        w = self.ws[wid]
        if w.status != Status.PENDING:
            raise Reverted(b"", f"WrongStatus({wid}, {w.status.name})")
        digest = self.claim_digest_of(wid, v)
        ok = digest == self.armed if self.route == "mock" else proof == b"good-proof-" + digest
        if not ok:
            raise Reverted(
                b"", f"ProofRejected({wid}, 0x{digest.hex()})", _receipt(999) if on_chain_refusal else None
            )
        status = Status.RELEASED if v == Verdict.CLEAN else Status.LOCKED
        self.ws[wid] = replace(w, status=status, verdict=v)
        self.submitted.append((wid, v, proof))
        return self._rcpt()

    def escalate(self, key: str, wid: int) -> dict[str, Any]:
        w = self.ws[wid]
        if w.status != Status.PENDING or self.chain.now <= w.queued_at + self.grace:
            raise Reverted(b"", f"GraceNotExpired({wid})")
        self.ws[wid] = replace(w, status=Status.LOCKED, unlock_at=w.queued_at + self.lock)
        self.calls.append(("escalate", wid))
        return self._rcpt()

    def finalize(self, key: str, wid: int) -> dict[str, Any]:
        w = self.ws[wid]
        if w.status != Status.LOCKED or self.chain.now < w.unlock_at:
            raise Reverted(b"", f"StillLocked({wid}, {w.unlock_at})")
        self.ws[wid] = replace(w, status=Status.RELEASED)
        self.calls.append(("finalize", wid))
        return self._rcpt()


def fake_ctx(
    route: str = "mock", f: Features = D1_FEATURES
) -> tuple[FakeContracts, features.WithdrawalContext]:
    """A FakeContracts with one Pending withdrawal and its loaded context."""
    c = FakeContracts(route)
    wid = c.add(f)
    return c, features.load(c, wid)  # type: ignore[arg-type]


# ---------------------------------------------------------------------- tests


def test_load_reads_and_cross_checks_both_candidates() -> None:
    c, ctx = fake_ctx()
    assert ctx.features == D1_FEATURES
    assert set(ctx.requests) == {Verdict.CLEAN, Verdict.SUSPICIOUS}
    for v, req in ctx.requests.items():
        assert req.request_hash == keccak256(req.file_bytes)
        assert req.tokens[codec.load_template().P] == (72986 if v == Verdict.SUSPICIOUS else 199905)
        assert req.claim_digest == c.claim_digest_of(ctx.id, v)
    assert ctx.mock_route
    s = ctx.summary()
    assert s["route"] == "mock" and set(s["request_hash"]) == {"CLEAN", "SUSPICIOUS"}


def test_load_matches_the_d1_fixture_hashes() -> None:
    _, ctx = fake_ctx()
    w = D1["withdrawals"][0]
    for v in (Verdict.CLEAN, Verdict.SUSPICIOUS):
        assert "0x" + ctx.requests[v].request_hash.hex() == w["request_hash"][v.name]


@pytest.mark.parametrize("what", ["request", "hash", "digest"])
def test_load_refuses_a_chain_codec_mismatch(what: str) -> None:
    c = FakeContracts()
    wid = c.add(D1_FEATURES)
    setattr(c, f"bad_{what}", (wid, Verdict.SUSPICIOUS))
    with pytest.raises(CrossCheckError, match="SUSPICIOUS"):
        features.load(c, wid)  # type: ignore[arg-type]


def test_load_refuses_event_features_that_differ_from_storage() -> None:
    c = FakeContracts()
    wid = c.add(D1_FEATURES)
    c.event_features[wid] = replace(D1_FEATURES, amount_bps=16)
    with pytest.raises(CrossCheckError, match="Queued event"):
        features.load(c, wid)  # type: ignore[arg-type]


def test_load_refuses_another_template() -> None:
    c = FakeContracts()
    wid = c.add(D1_FEATURES)
    c.epoch0 = replace(c.epoch0, template_hash=keccak256(b"another template"))
    with pytest.raises(CrossCheckError, match="not this epoch's codec"):
        features.load(c, wid)  # type: ignore[arg-type]
