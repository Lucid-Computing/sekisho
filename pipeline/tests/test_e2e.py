"""End to end on Anvil (SPEC § 7, "End to end"): scenarios D1 to D4 from the CLI, the pipeline loop,
the keeper, the fixtures backend and the status feed, against scripts/devnet.sh.

The devnet's verifier is MockVerifier, so every verdict here is route=mock: not verified by proof. Each
test starts from the devnet as devnet.sh left it (evm_snapshot and evm_revert).

Needs forge, anvil and cast (Foundry). Like the differential test, it fails without them unless
SEKISHO_SKIP_DIFFERENTIAL=1.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import subprocess
import urllib.request
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from conftest import _free_port, _tool

from sekisho import features
from sekisho.chain import Chain, Contracts, Deployment, Status
from sekisho.cli import main
from sekisho.codec import REPO_ROOT, Verdict
from sekisho.config import Config
from sekisho.fixtures import SCENARIOS, Replay, ScenarioResult
from sekisho.scenarios_gen import SCENARIO_DIR, T0
from sekisho.status import StatusSource, serve
from sekisho.watch import Pipeline

DEVNET_SH = REPO_ROOT / "scripts" / "devnet.sh"
D1 = json.loads((SCENARIO_DIR / "D1.json").read_text())


@dataclass
class Net:
    """A running devnet."""

    url: str
    deployment: Path
    c: Contracts


@pytest.fixture(scope="module")
def devnet() -> Iterator[Net]:
    """scripts/devnet.sh detached on a free port, genesis at the scenarios' T0."""
    if None in (_tool("forge"), _tool("anvil"), _tool("cast")):
        if os.environ.get("SEKISHO_SKIP_DIFFERENTIAL") == "1":
            pytest.skip("Foundry not found and SEKISHO_SKIP_DIFFERENTIAL=1")
        pytest.fail("forge, anvil and cast are required for the e2e test (Foundry in ~/.foundry/bin)")
    port = _free_port()
    name = f"pytest-e2e-{port}"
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
        "DEVNET_PIPELINE",
    ):
        env.pop(key, None)
    proc = subprocess.run(["bash", str(DEVNET_SH)], env=env, capture_output=True, text=True, timeout=600)
    m = re.search(r"anvil left running, pid (\d+)", proc.stdout)
    pid = int(m.group(1)) if m else None
    out_json = REPO_ROOT / "deployments" / f"{name}.json"
    try:
        if proc.returncode != 0 or pid is None:
            pytest.fail(f"devnet.sh failed ({proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
        url = f"http://127.0.0.1:{port}"
        c = Contracts(Chain(url), Deployment.load(out_json))
        yield Net(url, out_json, c)
        c.chain.close()
    finally:
        out_json.unlink(missing_ok=True)
        if pid is not None:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


@pytest.fixture
def net(devnet: Net, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Net]:
    """The devnet as devnet.sh left it, with the pipeline's environment pointed at it."""
    for key in [k for k in os.environ if k.startswith("SEKISHO_") and k != "SEKISHO_SKIP_DIFFERENTIAL"]:
        monkeypatch.delenv(key)
    monkeypatch.setenv("SEKISHO_RPC_URL", devnet.url)
    monkeypatch.setenv("SEKISHO_DEPLOYMENT", str(devnet.deployment))
    monkeypatch.setenv("SEKISHO_WORK_DIR", str(tmp_path / "work"))
    snap = devnet.c.chain.snapshot()
    try:
        yield devnet
    finally:
        devnet.c.chain.revert(snap)


def cfg() -> Config:
    return Config.from_env()


def test_scenarios_d1_to_d4(net: Net) -> None:
    """MILESTONES M5: D1 to D4 from the CLI's replay code, each from the same fresh state."""
    lines: list[str] = []
    replay = Replay(cfg(), net.c, out=lines.append)
    results: list[ScenarioResult] = replay.run_all()
    assert [r.name for r in results] == list(SCENARIOS)
    for r in results:
        failed = [c for c in r.checks if not c[1]]
        assert r.ok, f"{r.name}: {failed}"
    assert lines and all("route=mock" in ln and "not verified by proof" in ln for ln in lines)
    gas = {k: v for r in results for k, v in r.gas.items()}
    assert gas["submitVerdict CLEAN (fast release)"] < 500_000
    assert net.c.withdrawal_count() == 0, "run_all leaves the devnet fresh"


def test_d2_fails_when_no_verdict_is_submitted(net: Net, monkeypatch: pytest.MonkeyPatch) -> None:
    """Negative control for D2: if the gate refused every SUSPICIOUS verdict (or the pipeline never
    submitted), the council could still cancel the Pending withdrawals and no WETH would leave the bridge.
    D2 must fail anyway: its outcome is a lock after FLAG."""
    import sekisho.watch

    def refuse(c: object, key: str, ctx: features.WithdrawalContext, *args: object) -> object:
        raise sekisho.watch.SubmitRefused(ctx.id, "ProofRejected (negative control)", None)

    monkeypatch.setattr(sekisho.watch, "submit", refuse)
    r = Replay(cfg(), net.c, out=lambda m: None).run("D2")
    assert not r.ok
    failed = {name for name, ok, _ in r.checks if not ok}
    assert any("the pipeline submitted a verdict" in n for n in failed)
    assert any("locked for LOCK" in n for n in failed)
    assert any("still Locked before the council acts" in n for n in failed)


@pytest.mark.parametrize("name", SCENARIOS)
def test_cli_replay(net: Net, name: str, capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["replay", name]) == 0
    out = capsys.readouterr().out
    assert f"{name}: PASS" in out
    assert all("not verified by proof" in ln for ln in out.splitlines() if ln.strip())


def test_cli_replay_needs_a_fresh_devnet(net: Net, capsys: pytest.CaptureFixture[str]) -> None:
    assert main(["replay", "D1"]) == 0
    assert main(["replay", "D4"]) == 2
    assert "needs a fresh devnet" in capsys.readouterr().err


def _stage_d1(net: Net) -> int:
    return Replay(cfg(), net.c, out=lambda m: None).stage("D1", ScenarioResult("test"))[0]


def test_run_once_and_status(net: Net, capsys: pytest.CaptureFixture[str]) -> None:
    wid = _stage_d1(net)
    assert main(["run", "--once", "--no-status"]) == 0
    assert net.c.status_of(wid) == Status.RELEASED
    capsys.readouterr()
    assert main(["status"]) == 0
    out = capsys.readouterr().out
    assert "RELEASED; verdict CLEAN; route=mock (not verified by proof)" in out
    assert main(["status", "--id", str(wid)]) == 0
    detail = json.loads(capsys.readouterr().out)
    assert detail["verified_by_proof"] is False and detail["release_path"] == "fast"
    assert detail["request_hash"]["CLEAN"] == D1["withdrawals"][0]["request_hash"]["CLEAN"]
    assert detail["pipeline"]["state"] == "submitted"


def test_prove_without_submit(net: Net, capsys: pytest.CaptureFixture[str]) -> None:
    wid = _stage_d1(net)
    assert main(["prove", "--withdrawal", str(wid), "--no-submit"]) == 0
    assert "not submitted" in capsys.readouterr().out
    assert net.c.status_of(wid) == Status.PENDING
    assert main(["prove", "--withdrawal", str(wid)]) == 0
    assert net.c.status_of(wid) == Status.RELEASED


def test_keeper_command(net: Net) -> None:
    wid = _stage_d1(net)
    net.c.chain.increase_time(net.c.grace + 1)
    assert main(["keeper", "--once"]) == 0
    w = net.c.withdrawal(wid)
    assert w.status == Status.LOCKED and w.unlock_at == w.queued_at + net.c.lock


def _get(port: int, path: str) -> Any:  # noqa: ANN401
    with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=30) as r:
        assert r.headers["Access-Control-Allow-Origin"] == "*"
        return json.loads(r.read())


def test_status_feed_on_chain(net: Net) -> None:
    replay = Replay(cfg(), net.c, out=lambda m: None)
    replay.run("D2")  # five locked, then cancelled
    httpd, _ = serve(StatusSource(net.c, replay.journal, "mock"), 0)
    try:
        port = httpd.server_port
        snap = _get(port, "/status")
        assert snap["epoch"]["route"] == "mock" and "not verified by proof" in snap["epoch"]["label"]
        assert [w["id"] for w in snap["withdrawals"]] == [5, 4, 3, 2, 1]
        for w in snap["withdrawals"]:
            assert w["status"] == "CANCELLED" and w["verdict"] == "SUSPICIOUS" and w["prompt_word"] == "FLAG"
            assert w["verified_by_proof"] is False and w["lock_reason"] == "suspicious"
            assert w["gas"]["verdict"] > 0 and w["gas"]["cancelled"] > 0
        one = _get(port, "/withdrawals/5")
        assert one["claim_digest"]["SUSPICIOUS"] == "0x" + net.c.claim_digest_of(5, Verdict.SUSPICIOUS).hex()
        assert [e["event"] for e in one["events"]] == ["Queued", "Verdict", "Locked", "Cancelled"]
        assert one["journal"] and one["journal"][-1]["state"] == "submitted"
        assert _get(port, "/health") == {"ok": True}
    finally:
        httpd.shutdown()


def test_fixtures_backend_on_chain(net: Net, tmp_path: Path) -> None:
    """A synthetic manifest whose request entry is withdrawal 1's FLAG request: the verdict comes from
    the proved request. On this devnet the route is mock, so the submission is labelled as such."""
    wid = _stage_d1(net)
    ctx = features.load(net.c, wid)
    req = ctx.requests[Verdict.SUSPICIOUS].file_bytes
    wrapped = b"precomputed wrap (synthetic)"
    arts = tmp_path / "artifacts"
    arts.mkdir()
    (arts / "X.wrapped-proof").write_bytes(wrapped)

    def entry(name: str, kind: str, data: bytes) -> dict[str, Any]:
        return {"name": name, "kind": kind, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}

    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "artifacts": [
                    entry("X.req", "request", req),
                    entry("X.wrapped-proof", "wrapped-proof", wrapped),
                ]
            }
        )
    )
    c = cfg().with_overrides(backend="fixtures", manifest=manifest, artifacts_dir=arts)
    o = Pipeline(c, net.c, out=lambda m: None).process(wid)
    assert o.state == "submitted" and o.verdict == "SUSPICIOUS" and o.backend == "fixtures"
    assert o.submission is not None and o.submission["verified_by_proof"] is False
    assert net.c.status_of(wid) == Status.LOCKED


def test_fixtures_backend_without_artifacts_waits_clearly(net: Net, tmp_path: Path) -> None:
    """With no published proofs, the job waits with a clear reason (it is tried again, so a proof fetched
    later still serves it) and the withdrawal stays Pending: after GRACE the keeper escalates it (D4 path)."""
    wid = _stage_d1(net)
    empty = tmp_path / "manifest.json"
    empty.write_text(json.dumps({"artifacts": []}))
    o = Pipeline(cfg().with_overrides(backend="fixtures", manifest=empty), net.c, out=lambda m: None).process(
        wid
    )
    assert o.state == "waiting" and "lists no artifacts" in o.reason
    assert net.c.status_of(wid) == Status.PENDING
