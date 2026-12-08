"""submit.py: labels, the mock arming, and refusals (SPEC § 2.2, AGENTS.md labels)."""

from __future__ import annotations

from dataclasses import replace

import pytest
from test_features import fake_ctx

from sekisho.chain import Status
from sekisho.codec import Verdict
from sekisho.submit import Submission, SubmitRefused, arm_mock, route_label, submit, verdict_label

KEY = "0x" + "01" * 32


def test_a_mock_verdict_is_never_shown_as_verified() -> None:
    assert route_label("mock") == "route=mock (not verified by proof)"
    assert route_label("sp1-groth16") == "route=sp1-groth16 (verified by proof)"
    assert route_label("attested") == "route=attested (not verified by proof)"
    assert route_label("") == "route=unknown (not verified by proof)"
    sub = Submission(1, Verdict.CLEAN, "mock", "0x00", 1, 2, Status.RELEASED)
    j = sub.to_json()
    assert j["verified_by_proof"] is False and "not verified by proof" in j["label"]
    assert Submission(1, Verdict.CLEAN, "sp1-groth16", "0x00", 1, 2, Status.RELEASED).to_json()[
        "verified_by_proof"
    ]
    other = Submission(1, Verdict.CLEAN, "other", "0x00", 1, 2, Status.RELEASED)
    assert not other.to_json()["verified_by_proof"]


def test_verdict_label_uses_the_prompt_word() -> None:
    assert verdict_label(Verdict.SUSPICIOUS) == "SUSPICIOUS (prompt word FLAG)"
    assert verdict_label(Verdict.CLEAN) == "CLEAN (prompt word CLEAN)"


def test_mock_route_arms_the_gate_digest_then_submits() -> None:
    c, ctx = fake_ctx("mock")
    sub = submit(c, KEY, ctx, Verdict.CLEAN, b"")  # type: ignore[arg-type]
    assert c.armed == ctx.requests[Verdict.CLEAN].claim_digest
    assert sub.status_after == Status.RELEASED and sub.mock and sub.arm_tx is not None


def test_real_route_sends_the_proof_and_needs_one() -> None:
    c, ctx = fake_ctx("sp1-groth16")
    with pytest.raises(SubmitRefused, match="no proof bytes"):
        submit(c, KEY, ctx, Verdict.SUSPICIOUS, b"")  # type: ignore[arg-type]
    with pytest.raises(SubmitRefused, match="ProofRejected"):
        submit(c, KEY, ctx, Verdict.SUSPICIOUS, b"bad")  # type: ignore[arg-type]
    assert c.status_of(1) == Status.PENDING
    good = b"good-proof-" + ctx.requests[Verdict.SUSPICIOUS].claim_digest
    sub = submit(c, KEY, ctx, Verdict.SUSPICIOUS, good)  # type: ignore[arg-type]
    assert sub.status_after == Status.LOCKED and not sub.mock and c.armed is None


def test_mock_cannot_be_armed_outside_anvil() -> None:
    c, ctx = fake_ctx("mock")
    with pytest.raises(SubmitRefused, match="Anvil only"):
        arm_mock(c, KEY, replace(ctx, chain_id=1), b"\0" * 32)  # type: ignore[arg-type]
