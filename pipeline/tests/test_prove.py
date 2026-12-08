"""prove.py: backends, the cp_verify acceptance rule, and the cp_prove driver (SPEC § 3)."""

from __future__ import annotations

import json
import os
import stat
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from test_features import CONFIG_HASH, D1_FEATURES, D2, MODEL_ID, fake_ctx

from sekisho.claim import CONFIG_FILES, config_hash
from sekisho.codec import Features, Verdict
from sekisho.config import Config
from sekisho.prove import (
    GatewayBackend,
    LocalBackend,
    MockBackend,
    MockModel,
    OfflineBackend,
    ProofFailed,
    ProverUnavailable,
    VerifyError,
    cp_prove_command,
    make_backend,
    request_range,
    run_cp_verify,
    verify_for_withdrawal,
)

DEPS = Path(os.environ.get("SEKISHO_DEPS_DIR", Path(__file__).resolve().parents[3] / "sekisho-deps"))
NATIVE_CP_VERIFY = Path(
    os.environ.get("SEKISHO_TEST_CP_VERIFY", DEPS / "m1-native" / "bin-macos" / "cp_verify")
)
SMALL = DEPS / "flashprove" / "examples" / "accepted-proof"


def script(path: Path, body: str) -> Path:
    """An executable Python script."""
    path.write_text(f"#!{sys.executable}\n{body}")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return path


FAKE_VERIFY = """
import os, struct, sys
req = open(sys.argv[3], "rb").read()
r, e = struct.unpack("<2I", req[-8:])
mode = os.environ.get("FAKE_VERIFY", "yes")
if mode == "no":
    print("refused by the stage request"); print("NO: proof-refused"); sys.exit(1)
r = r + 1 if mode == "wrong-range" else r
sh = 4 if mode == "wrong-sh" else 8
print(f"covered: r={r} e={e} T=1024 sh={sh} y=yes policy=exact-match above-clip=0")
print("YES")
"""


def config_dir(tmp: Path) -> Path:
    d = tmp / "config"
    d.mkdir()
    for n in CONFIG_FILES:
        (d / n).write_bytes(n.encode())
    return d


# ---------------------------------------------------------------------- mock stand-in


def test_mock_model_gives_the_scenario_verdicts() -> None:
    m = MockModel()
    assert m.decide(D1_FEATURES) == Verdict.CLEAN
    for w in D2["withdrawals"]:
        assert m.decide(Features.from_json(w["expected_features"])) == Verdict.SUSPICIOUS
    assert "not Maverick" in m.label


def test_mock_backend_is_labelled_and_makes_no_proof(tmp_path: Path) -> None:
    _, ctx = fake_ctx("mock")
    res = MockBackend().prove(ctx, tmp_path)
    assert res.mock and res.verdict == Verdict.CLEAN and res.proof_path is None
    assert any("route=mock" in n and "not verified by proof" in n for n in res.notes)
    assert (
        res.request_path is not None
        and res.request_path.read_bytes() == ctx.requests[Verdict.CLEAN].file_bytes
    )
    assert (tmp_path / "zero.y").read_bytes() == b"\0\0\0\0"


@pytest.mark.parametrize(("route", "chain_id"), [("sp1-groth16", 31337), ("mock", 11155111)])
def test_mock_backend_refuses_outside_anvil_mock(tmp_path: Path, route: str, chain_id: int) -> None:
    _, ctx = fake_ctx(route)
    ctx = replace(ctx, chain_id=chain_id)
    with pytest.raises(ProverUnavailable, match="mock backend refused"):
        MockBackend().prove(ctx, tmp_path)


def test_offline_and_gateway_raise_unavailable(tmp_path: Path) -> None:
    _, ctx = fake_ctx()
    with pytest.raises(ProverUnavailable, match="offline"):
        OfflineBackend().prove(ctx, tmp_path)
    with pytest.raises(ProverUnavailable, match="not implemented"):
        GatewayBackend().prove(ctx, tmp_path)


def test_make_backend_auto() -> None:
    cfg = Config()
    assert make_backend(cfg, "mock", 31337).name == "mock"
    assert make_backend(cfg, "sp1-groth16", 31337).name == "fixtures"
    assert make_backend(cfg, "mock", 1).name == "fixtures"
    for name in ("mock", "fixtures", "local", "gateway", "offline"):
        assert make_backend(cfg.with_overrides(backend=name), "sp1-groth16", 1).name == name


# ---------------------------------------------------------------------- cp_verify


def test_request_range_reads_r_and_e() -> None:
    _, ctx = fake_ctx()
    assert request_range(ctx.requests[Verdict.CLEAN].file_bytes) == (678, 680)


@pytest.mark.parametrize(
    ("mode", "accepted", "why"),
    [
        ("yes", True, "YES"),
        ("no", False, "NO: proof-refused"),
        ("wrong-range", False, "r=678 e=680"),
        ("wrong-sh", False, "sh=8"),
    ],
)
def test_cp_verify_acceptance_rule(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str, accepted: bool, why: str
) -> None:
    _, ctx = fake_ctx()
    req = tmp_path / "w.req"
    req.write_bytes(ctx.requests[Verdict.CLEAN].file_bytes)
    (tmp_path / "p").write_bytes(b"proof")
    monkeypatch.setenv("FAKE_VERIFY", mode)
    res = run_cp_verify(
        script(tmp_path / "cp_verify", FAKE_VERIFY), tmp_path, tmp_path, req, req, tmp_path / "p", "ab" * 32
    )
    assert res.accepted is accepted
    assert why in res.reason
    assert res.log_path.is_file()


def test_cp_verify_missing_binary(tmp_path: Path) -> None:
    with pytest.raises(VerifyError, match="not found"):
        run_cp_verify(tmp_path / "nope", tmp_path, tmp_path, tmp_path, tmp_path, tmp_path, "00" * 32)


@pytest.mark.skipif(
    not (NATIVE_CP_VERIFY.is_file() and (SMALL / "example.proof").is_file()),
    reason="native cp_verify or FlashProve's accepted-proof example not found (sekisho-deps)",
)
def test_real_cp_verify_on_the_small_upstream_example(tmp_path: Path) -> None:
    """The pinned cp_verify (M1 check 1 build) accepts FlashProve's accepted-proof example and refuses
    a copy with one prompt token changed. The example has e = T and y = 199, so it uses its own y."""
    cid = (SMALL / "ID.txt").read_text().strip()
    args = (SMALL / "config", SMALL / "ivk")
    ok = run_cp_verify(
        NATIVE_CP_VERIFY, *args, SMALL / "example.req", SMALL / "example.y", SMALL / "example.proof", cid, 4,
        log_path=tmp_path / "ok.log",
    )  # fmt: skip
    assert ok.accepted, ok.reason
    assert ok.covered is not None and ok.covered.startswith("covered: r=60 e=64 ")
    tampered = bytearray((SMALL / "example.req").read_bytes())
    tampered[4 * 30] ^= 1
    (tmp_path / "t.req").write_bytes(tampered)
    bad = run_cp_verify(
        NATIVE_CP_VERIFY, *args, tmp_path / "t.req", SMALL / "example.y", SMALL / "example.proof", cid, 4,
        log_path=tmp_path / "bad.log",
    )  # fmt: skip
    assert not bad.accepted
    assert bad.exit_code == 1 and bad.last_line.startswith("NO:")
    wrong_id = run_cp_verify(
        NATIVE_CP_VERIFY, *args, SMALL / "example.req", SMALL / "example.y", SMALL / "example.proof",
        "00" * 32, 4, log_path=tmp_path / "id.log",
    )  # fmt: skip
    assert not wrong_id.accepted


def _verify_cfg(tmp: Path, cid: str | None = None) -> Config:
    cfgdir = config_dir(tmp)
    return Config(
        cp_verify=script(tmp / "cp_verify", FAKE_VERIFY),
        fp_config_dir=cfgdir,
        fp_ivk_dir=tmp,
        commitment_id=cid or MODEL_ID.hex(),
        work_dir=tmp,
    )


def test_verify_for_withdrawal_checks_model_and_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FAKE_VERIFY", "yes")
    _, ctx = fake_ctx("sp1-groth16")
    proof = tmp_path / "p.proof"
    proof.write_bytes(b"x")
    with pytest.raises(VerifyError, match="SEKISHO_CP_VERIFY"):
        verify_for_withdrawal(Config(), ctx, Verdict.CLEAN, proof, tmp_path)
    cfg = _verify_cfg(tmp_path)
    with pytest.raises(VerifyError, match="configHash"):
        verify_for_withdrawal(cfg, ctx, Verdict.CLEAN, proof, tmp_path / "job")
    ctx = replace(ctx, epoch=replace(ctx.epoch, config_hash=config_hash(cfg.fp_config_dir)))  # type: ignore[arg-type]
    res = verify_for_withdrawal(cfg, ctx, Verdict.CLEAN, proof, tmp_path / "job")
    assert res.accepted
    assert (tmp_path / "job" / "w1-CLEAN.req").read_bytes() == ctx.requests[Verdict.CLEAN].file_bytes
    with pytest.raises(VerifyError, match="not the modelId"):
        verify_for_withdrawal(
            cfg.with_overrides(commitment_id="33" * 32), ctx, Verdict.CLEAN, proof, tmp_path
        )
    monkeypatch.setenv("FAKE_VERIFY", "no")
    with pytest.raises(VerifyError, match="refused"):
        verify_for_withdrawal(cfg, ctx, Verdict.CLEAN, proof, tmp_path / "job")
    assert CONFIG_HASH != ctx.epoch.config_hash


# ---------------------------------------------------------------------- local backend (cp_prove)

FAKE_PROVE = """
import os, sys
a = sys.argv
src, out = a[a.index("-in") + 1], a[a.index("-out") + 1]
os.makedirs(out, exist_ok=True)
assert os.environ["HOME"].endswith("home") and os.environ["TMPDIR"].endswith("tmp")
proved = os.environ.get("FAKE_PROVE", "SUSPICIOUS")
for name in sorted(os.listdir(src)):
    stem = name[:-4]
    if stem.endswith("-" + proved):
        open(os.path.join(out, stem + ".proof"), "wb").write(b"proof of " + stem.encode())
        y = b"\\1\\0\\0\\0" if os.environ.get("FAKE_BAD_Y") == "1" else b"\\0\\0\\0\\0"
        open(os.path.join(out, stem + ".y"), "wb").write(y)
    else:
        open(os.path.join(out, stem + ".failed"), "w").write("not the model's reply")
"""


def test_cp_prove_command_matches_the_gpu_runbook() -> None:
    cmd = cp_prove_command(Path("/fp/cp_prove"), Path("/isk"), Path("/seed.bin"), Path("/in"), Path("/out"))
    assert cmd == [
        "/fp/cp_prove", "-isk", "/isk", "-public-weights", "/seed.bin", "-in", "/in", "-out", "/out",
        "-in-step", "1", "-memory", "lean",
    ]  # fmt: skip


def test_local_backend_needs_configuration(tmp_path: Path) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    with pytest.raises(ProverUnavailable, match="SEKISHO_CP_PROVE"):
        LocalBackend(Config()).prove(ctx, tmp_path)


def _local(tmp: Path) -> tuple[LocalBackend, Config]:
    cfg = _verify_cfg(tmp).with_overrides(
        cp_prove=script(tmp / "cp_prove", FAKE_PROVE), fp_isk_dir=tmp, fp_public_seed=tmp / "seed"
    )
    return LocalBackend(cfg), cfg


def test_local_backend_takes_the_candidate_the_model_proved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FAKE_VERIFY", "yes")
    monkeypatch.setenv("FAKE_PROVE", "SUSPICIOUS")
    backend, cfg = _local(tmp_path)
    _, ctx = fake_ctx("sp1-groth16")
    assert cfg.fp_config_dir is not None
    ctx = replace(ctx, epoch=replace(ctx.epoch, config_hash=config_hash(cfg.fp_config_dir)))
    res = backend.prove(ctx, tmp_path / "job")
    assert res.verdict == Verdict.SUSPICIOUS and not res.mock
    assert res.verify is not None and res.verify.accepted
    assert res.proof_path is not None and res.proof_path.read_bytes() == b"proof of w1-SUSPICIOUS"
    run = res.proof_path.parents[1]
    assert (run / "command.txt").read_text().startswith("HOME=")
    assert sorted(p.name for p in (run / "in").iterdir()) == ["w1-CLEAN.req", "w1-SUSPICIOUS.req"]

    monkeypatch.setenv("FAKE_PROVE", "NEITHER")
    with pytest.raises(ProofFailed, match="exactly one proved candidate, got none"):
        backend.prove(ctx, tmp_path / "job2")
    monkeypatch.setenv("FAKE_PROVE", "CLEAN")
    monkeypatch.setenv("FAKE_BAD_Y", "1")
    with pytest.raises(ProofFailed, match="four zero bytes"):
        backend.prove(ctx, tmp_path / "job3")


def test_journal_json_of_verify_result(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_VERIFY", "yes")
    _, ctx = fake_ctx()
    req = tmp_path / "w.req"
    req.write_bytes(ctx.requests[Verdict.CLEAN].file_bytes)
    res = run_cp_verify(script(tmp_path / "v", FAKE_VERIFY), tmp_path, tmp_path, req, req, req, "ab" * 32)
    assert json.loads(json.dumps(res.to_json()))["accepted"] is True
