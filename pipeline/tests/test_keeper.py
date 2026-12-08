"""keeper.py: escalate after GRACE, finalize after unlockAt (SPEC § 2.2, ARCHITECTURE D4)."""

from __future__ import annotations

from dataclasses import replace

from test_features import D1_FEATURES, FakeContracts

from sekisho.chain import Reverted, Status
from sekisho.keeper import Keeper

KEY = "0x" + "01" * 32


def test_keeper_escalates_after_grace_then_finalizes_after_lock() -> None:
    c = FakeContracts()
    wid = c.add(D1_FEATURES)
    lines: list[str] = []
    records: list[dict[str, object]] = []
    k = Keeper(c, KEY, out=lines.append, record=records.append)  # type: ignore[arg-type]
    assert k.tick() == []
    c.chain.now += c.grace  # exactly queuedAt + GRACE: not yet (the gate needs now > queuedAt + GRACE)
    assert k.tick() == []
    c.chain.now += 1
    acts = k.tick()
    assert [a["action"] for a in acts] == ["escalate"] and c.status_of(wid) == Status.LOCKED
    assert records and records[0]["action"] == "escalate"
    assert k.tick() == []
    c.chain.now = c.ws[wid].unlock_at
    assert [a["action"] for a in k.tick()] == ["finalize"]
    assert c.status_of(wid) == Status.RELEASED
    assert k.tick() == [] and wid in k._done
    assert any("escalate(1)" in ln for ln in lines)


def test_keeper_without_finalize() -> None:
    c = FakeContracts()
    wid = c.add(D1_FEATURES)
    c.ws[wid] = replace(c.ws[wid], status=Status.LOCKED, unlock_at=c.chain.now)
    assert Keeper(c, KEY, finalize=False, out=lambda m: None).tick() == []  # type: ignore[arg-type]
    assert c.status_of(wid) == Status.LOCKED


def test_keeper_survives_a_race() -> None:
    """Someone else acted first: the simulation reverts, the keeper logs it and records nothing."""
    c = FakeContracts()
    wid = c.add(D1_FEATURES)
    c.chain.now += c.grace + 1

    def taken(key: str, i: int) -> dict[str, object]:
        raise Reverted(b"", f"WrongStatus({i}, LOCKED)")

    c.escalate = taken  # type: ignore[method-assign]
    lines: list[str] = []
    assert Keeper(c, KEY, out=lines.append).tick() == []  # type: ignore[arg-type]
    assert any("not sent: WrongStatus(1, LOCKED)" in ln for ln in lines)
    assert c.status_of(wid) == Status.PENDING
