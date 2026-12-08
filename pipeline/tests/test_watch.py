"""watch.py: the watcher and one job end to end on FakeContracts (SPEC § 3 rules).

The same pipeline on a real devnet runs in test_e2e.py.
"""

from __future__ import annotations

import threading
from pathlib import Path

import httpx
import pytest
from test_features import D1_FEATURES, D2, FakeContracts

from sekisho.chain import RpcError, Status
from sekisho.codec import Features, Verdict
from sekisho.config import Config
from sekisho.features import WithdrawalContext
from sekisho.fixtures import FixtureMissing
from sekisho.keeper import Keeper
from sekisho.prove import MockBackend, OfflineBackend, ProofFailed, ProofResult
from sekisho.watch import Pipeline, Watcher

D2_LAST = Features.from_json(D2["withdrawals"][-1]["expected_features"])


class Fixed:
    """A backend that returns a fixed result or raises."""

    name = "fixed"

    def __init__(self, result: ProofResult | Exception) -> None:
        self.result = result

    def prove(self, ctx: WithdrawalContext, job_dir: Path) -> ProofResult:
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def pipeline(c: FakeContracts, backend: object, tmp: Path, lines: list[str] | None = None) -> Pipeline:
    cfg = Config(work_dir=tmp, journal=tmp / "journal.jsonl")
    out = lines.append if lines is not None else (lambda m: None)
    return Pipeline(cfg, c, backend, out=out)  # type: ignore[arg-type]


def test_watcher_returns_new_ids_once() -> None:
    c = FakeContracts()
    w = Watcher(c)  # type: ignore[arg-type]
    c.add(D1_FEATURES)
    assert w.poll() == [1]
    assert w.poll() == []
    c.chain.head += 1
    c.add(D1_FEATURES)
    assert w.poll() == [2]


def test_mock_job_end_to_end_is_labelled(tmp_path: Path) -> None:
    c = FakeContracts("mock")
    a, b = c.add(D1_FEATURES), c.add(D2_LAST)
    lines: list[str] = []
    p = pipeline(c, MockBackend(), tmp_path, lines)
    oa, ob = p.process(a), p.process(b)
    assert (oa.state, oa.verdict) == ("submitted", "CLEAN") and c.status_of(a) == Status.RELEASED
    assert (ob.state, ob.verdict) == ("submitted", "SUSPICIOUS") and c.status_of(b) == Status.LOCKED
    assert all("route=mock" in ln and "not verified by proof" in ln for ln in lines if "#" in ln)
    j = p.journal.entries()
    assert j[-1]["verified_by_proof"] is False and j[-1]["gate"] == c.dep.gate
    assert p.process(a).state == "skipped"


def test_offline_prover_waits_and_the_keeper_escalates(tmp_path: Path) -> None:
    c = FakeContracts("mock")
    wid = c.add(D1_FEATURES)
    p = pipeline(c, OfflineBackend(), tmp_path)
    p.retry_seconds = 0
    keeper = Keeper(c, p.key, out=lambda m: None)  # type: ignore[arg-type]
    outs = list(p.run(Watcher(c), keeper, once=True))  # type: ignore[arg-type]
    assert [o.state for o in outs] == ["waiting"] and c.status_of(wid) == Status.PENDING
    c.chain.now += c.grace + 1
    outs = list(p.run(Watcher(c), keeper, once=True))  # type: ignore[arg-type]
    assert [o.state for o in outs] == ["skipped"]
    assert c.status_of(wid) == Status.LOCKED
    assert any(e.get("action") == "escalate" for e in p.journal.entries())


def test_failed_proof_and_cross_check(tmp_path: Path) -> None:
    c = FakeContracts("mock")
    wid = c.add(D1_FEATURES)
    p = pipeline(c, Fixed(ProofFailed("reply is not a verdict")), tmp_path)
    o = p.process(wid)
    assert o.state == "failed" and "reply is not a verdict" in o.reason and c.status_of(wid) == Status.PENDING
    c.bad_request = (wid, Verdict.CLEAN)
    o = p.process(wid)
    assert o.state == "failed" and "requestOf differs" in o.reason


def test_a_mock_verdict_never_reaches_a_real_verifier(tmp_path: Path) -> None:
    c = FakeContracts("sp1-groth16")
    wid = c.add(D1_FEATURES)
    res = ProofResult(Verdict.CLEAN, "fake", "stand-in", mock=True)
    o = pipeline(c, Fixed(res), tmp_path).process(wid)
    assert o.state == "failed" and "only to MockVerifier" in o.reason and c.submitted == []


def test_real_route_without_wrap_fails_before_submitting(tmp_path: Path) -> None:
    c = FakeContracts("sp1-groth16")
    wid = c.add(D1_FEATURES)
    o = pipeline(c, Fixed(ProofResult(Verdict.CLEAN, "fake", "model", mock=False)), tmp_path).process(wid)
    assert o.state == "failed" and "verify before wrapping" in o.reason and c.submitted == []


def test_real_route_with_a_precomputed_wrap(tmp_path: Path) -> None:
    c = FakeContracts("sp1-groth16")
    wid = c.add(D2_LAST)
    digest = c.claim_digest_of(wid, Verdict.SUSPICIOUS)
    res = ProofResult(Verdict.SUSPICIOUS, "fake", "model", mock=False, wrapped_proof=b"good-proof-" + digest)
    o = pipeline(c, Fixed(res), tmp_path).process(wid)
    assert o.state == "submitted" and o.submission is not None and o.submission["verified_by_proof"] is True
    assert c.submitted == [(wid, Verdict.SUSPICIOUS, b"good-proof-" + digest)]
    assert c.armed is None


def test_bad_wrapped_proof_is_refused_and_recorded(tmp_path: Path) -> None:
    c = FakeContracts("sp1-groth16")
    wid = c.add(D1_FEATURES)
    res = ProofResult(Verdict.CLEAN, "fake", "model", mock=False, wrapped_proof=b"tampered")
    o = pipeline(c, Fixed(res), tmp_path).process(wid)
    assert (
        o.state == "refused" and o.reason.startswith("ProofRejected") and c.status_of(wid) == Status.PENDING
    )


def test_grace_expired_is_left_to_the_keeper(tmp_path: Path) -> None:
    c = FakeContracts("mock")
    wid = c.add(D1_FEATURES)
    c.chain.now += c.grace + 1
    assert pipeline(c, MockBackend(), tmp_path).process(wid).state == "skipped"
    assert c.submitted == []


def test_run_stops_on_event(tmp_path: Path) -> None:
    c = FakeContracts("mock")
    c.add(D1_FEATURES)
    p = pipeline(c, MockBackend(), tmp_path)
    stop = threading.Event()
    seen = []
    for o in p.run(Watcher(c), None, stop):  # type: ignore[arg-type]
        seen.append(o.state)
        stop.set()
    assert seen == ["submitted"]


@pytest.mark.parametrize("route", ["mock", "sp1-groth16"])
def test_unknown_withdrawal_fails_cleanly(tmp_path: Path, route: str) -> None:
    c = FakeContracts(route)
    o = pipeline(c, MockBackend(), tmp_path).process(9)
    assert o.state == "failed" and "UnknownWithdrawal" in o.reason


def test_auto_backend_follows_the_route(tmp_path: Path) -> None:
    """auto picks the backend per route: a council epoch that swaps MockVerifier for ZkVmVerifier while
    `sekisho run` is up sends later jobs to the fixtures backend, not to the cached mock."""
    c = FakeContracts("mock")
    p = Pipeline(Config(work_dir=tmp_path, journal=tmp_path / "j.jsonl", backend="auto"), c)  # type: ignore[arg-type]
    assert p.backend_for("mock").name == "mock"
    assert p.backend_for("sp1-groth16").name == "fixtures"
    assert p.backend_for("mock") is p.backend_for("mock")
    # A backend named in the configuration serves every route.
    p = Pipeline(Config(work_dir=tmp_path, journal=tmp_path / "j.jsonl", backend="mock"), c)  # type: ignore[arg-type]
    assert p.backend_for("sp1-groth16").name == "mock"


def test_a_missing_fixture_waits_and_is_tried_again(tmp_path: Path) -> None:
    """A proof listed but not downloaded yet leaves the job waiting, not failed: fetching it while
    `sekisho run` is up still serves the queued withdrawal."""
    c = FakeContracts("mock")
    wid = c.add(D1_FEATURES)
    backend = Fixed(FixtureMissing("D1.proof is not in artifacts: download it"))
    p = pipeline(c, backend, tmp_path)
    p.retry_seconds = 0
    o = p.process(wid)
    assert o.state == "waiting" and "download it" in o.reason and wid not in p.done
    p._backend = MockBackend()  # the proof "arrives"
    outs = list(p.run(Watcher(c), None, once=True))  # type: ignore[arg-type]
    assert [x.state for x in outs] == ["submitted"] and c.status_of(wid) == Status.RELEASED


class Flaky:
    """Raises `err` on the first `n` calls of the wrapped method, then calls through."""

    def __init__(self, fn: object, err: Exception, n: int = 1) -> None:
        self.fn, self.err, self.n = fn, err, n

    def __call__(self, *a: object, **k: object) -> object:
        if self.n > 0:
            self.n -= 1
            raise self.err
        return self.fn(*a, **k)  # type: ignore[operator]


@pytest.mark.parametrize(
    "err", [RpcError("eth_getTransactionReceipt: timeout"), httpx.ConnectError("connection refused")]
)
def test_an_rpc_error_leaves_the_job_waiting_and_the_loop_running(tmp_path: Path, err: Exception) -> None:
    c = FakeContracts("mock")
    wid = c.add(D1_FEATURES)
    c.submit_verdict = Flaky(c.submit_verdict, err)  # type: ignore[method-assign]
    p = pipeline(c, MockBackend(), tmp_path)
    p.retry_seconds = 0
    outs = list(p.run(Watcher(c), None, once=True))  # type: ignore[arg-type]
    assert [o.state for o in outs] == ["waiting"] and "RPC error" in outs[0].reason
    outs = list(p.run(Watcher(c), None, once=True))  # type: ignore[arg-type]
    assert [o.state for o in outs] == ["submitted"] and c.status_of(wid) == Status.RELEASED
    # An RPC error while polling does not end the loop either.
    c.chain.block_number = Flaky(c.chain.block_number, err)  # type: ignore[method-assign]
    assert list(p.run(Watcher(c), None, once=True)) == []  # type: ignore[arg-type]


def test_the_keeper_survives_an_rpc_error(tmp_path: Path) -> None:
    c = FakeContracts("mock")
    wid = c.add(D1_FEATURES)
    c.chain.now += c.grace + 1
    lines: list[str] = []
    k = Keeper(c, "0x" + "1" * 64, out=lines.append)  # type: ignore[arg-type]
    c.escalate = Flaky(c.escalate, RpcError("timeout"))  # type: ignore[method-assign]
    assert k.tick() == [] and any("RPC error" in ln for ln in lines)
    c.withdrawal_count = Flaky(c.withdrawal_count, httpx.ReadTimeout("slow"))  # type: ignore[method-assign]
    assert k.tick() == []
    assert [a["action"] for a in k.tick()] == ["escalate"] and c.status_of(wid) == Status.LOCKED
