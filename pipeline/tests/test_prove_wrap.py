"""wrap.py: the CASE directory, the `sekisho-wrap` command line, and the spend switch.

The real host is wrapper/host (`sekisho-wrap`). Its integration test runs FlashProve's small example in
SP1 execute mode (no proof, no spend; minutes and several GiB), so it is opt-in: it runs only with
SEKISHO_WRAPPER_EXECUTE=1 and a built host and guest ELFs, and is skipped otherwise.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from test_features import fake_ctx
from test_prove import SMALL, config_dir, script

from sekisho.claim import claim_digest, config_hash, model_id
from sekisho.codec import REPO_ROOT, Verdict, keccak256
from sekisho.config import Config
from sekisho.prove import ProofResult, VerifyResult
from sekisho.wrap import WrapError, Wrapper, prepare_case

FAKE_HOST = """
import os, pathlib, sys
a = sys.argv
digest = os.environ["FAKE_DIGEST"]
if a[1] == "execute":
    case = pathlib.Path(a[2])
    for f in ("config/policy.txt", "ivk/key.bin", "ivk/leaf/0.bin", "request.req", "proof", "id.txt"):
        assert (case / f).is_file(), f
    print("  key      exit=0 cycles=1"); print(f"COMMITTED claimDigest {digest}")
    print("  expected claimDigest 0x" + "ee" * 32)
elif a[1] == "prove":
    assert "--network" in a and "--owner-approved-spend" in a and "--case" in a
    assert a[a.index("--program-vkey") + 1] == "0x" + "5a" * 32
    print(f"claimDigest {digest}"); print("groth16 proof 0x" + "a1b2" * 8)
else:
    sys.exit(2)
"""


def _ivk(tmp: Path) -> Path:
    (tmp / "ivk" / "leaf").mkdir(parents=True)
    (tmp / "ivk" / "key.bin").write_bytes(b"key")
    (tmp / "ivk" / "leaf" / "0.bin").write_bytes(b"leaf")
    return tmp / "ivk"


def test_prepare_case_layout(tmp_path: Path) -> None:
    proof = tmp_path / "x.proof"
    proof.write_bytes(b"proof")
    d = prepare_case(tmp_path / "case", config_dir(tmp_path), _ivk(tmp_path), b"req", proof, "ab" * 32)
    files = sorted(str(p.relative_to(d)) for p in d.rglob("*") if p.is_file())
    assert files == [
        "config/KL.bin",
        "config/layout.txt",
        "config/policy.txt",
        "id.txt",
        "ivk/key.bin",
        "ivk/leaf/0.bin",
        "proof",
        "request.req",
    ]
    with pytest.raises(WrapError, match="missing configuration"):
        prepare_case(tmp_path / "c2", tmp_path / "nowhere", _ivk(tmp_path / "b"), b"", proof, "")


VKEY = bytes.fromhex("5a" * 32)


def _verified(tmp: Path, v: Verdict) -> ProofResult:
    proof = tmp / "p.proof"
    proof.write_bytes(b"flashprove proof")
    vr = VerifyResult(
        True, 0, "YES", "covered: r=678 e=680 sh=8 policy=exact-match", 1.0, tmp / "v.log", "YES"
    )
    return ProofResult(v, "local", "test", False, proof_path=proof, verify=vr)


def _cfg(tmp: Path, prove: bool) -> Config:
    tmp.mkdir(parents=True, exist_ok=True)
    (tmp / "cpv.elf").write_bytes(b"elf")
    (tmp / "agg.elf").write_bytes(b"elf")
    return Config(
        wrapper_host=script(tmp / "sekisho-wrap", FAKE_HOST),
        cpv_elf=tmp / "cpv.elf",
        agg_elf=tmp / "agg.elf",
        fp_config_dir=config_dir(tmp),
        fp_ivk_dir=_ivk(tmp),
        commitment_id="11" * 32,
        wrap_prove=prove,
        wrap_stage_gas_limit=1,
        wrap_agg_gas_limit=2,
        wrap_max_price_per_pgu=3,
    )


def test_wrap_execute_then_prove(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    monkeypatch.setenv("FAKE_DIGEST", "0x" + ctx.requests[Verdict.CLEAN].claim_digest.hex())
    out = Wrapper(_cfg(tmp_path, True)).wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job", VKEY)
    assert out == bytes.fromhex("a1b2" * 8)
    assert (tmp_path / "job" / "wrap-w1-CLEAN.run.wrapped-proof").read_bytes() == out


def test_wrap_refuses_without_the_spend_switch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    monkeypatch.setenv("FAKE_DIGEST", "0x" + ctx.requests[Verdict.CLEAN].claim_digest.hex())
    with pytest.raises(WrapError, match="owner's approval"):
        Wrapper(_cfg(tmp_path, False)).wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job", VKEY)
    cfg = _cfg(tmp_path / "b", True).with_overrides(wrap_agg_gas_limit=None)
    with pytest.raises(WrapError, match="spend caps"):
        Wrapper(cfg).wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job2", VKEY)


def test_wrap_passes_the_pinned_program_key_and_refuses_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The host must get the key the epoch's ZkVmVerifier pins (FAKE_HOST asserts it), so it can refuse an
    ELF with another key before spending. No key at all is refused here."""
    _, ctx = fake_ctx("sp1-groth16")
    monkeypatch.setenv("FAKE_DIGEST", "0x" + ctx.requests[Verdict.CLEAN].claim_digest.hex())
    w = Wrapper(_cfg(tmp_path, True))
    for bad in (bytes(32), b"short"):
        with pytest.raises(WrapError, match="no program key"):
            w.wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job", bad)
    with pytest.raises(WrapError, match="exited"):
        w.wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job2", bytes.fromhex("11" * 32))


def test_wrap_refuses_another_digest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_DIGEST", "0x" + "99" * 32)
    _, ctx = fake_ctx("sp1-groth16")
    with pytest.raises(WrapError, match="the gate expects"):
        Wrapper(_cfg(tmp_path, True)).wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job", VKEY)


def test_wrap_refuses_an_unverified_proof(tmp_path: Path) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    res = _verified(tmp_path, Verdict.CLEAN)
    res.verify = None
    with pytest.raises(WrapError, match="verify before wrapping"):
        Wrapper(_cfg(tmp_path, True)).wrap(ctx, res, tmp_path / "job", VKEY)


def test_wrap_needs_a_host(tmp_path: Path) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    cfg = _cfg(tmp_path, True).with_overrides(wrapper_host=tmp_path / "missing")
    with pytest.raises(WrapError, match="SEKISHO_WRAPPER_HOST"):
        Wrapper(cfg).wrap(ctx, _verified(tmp_path, Verdict.CLEAN), tmp_path / "job", VKEY)


REAL = Config.from_env()
TEST_AGG = REPO_ROOT / "wrapper" / "build" / "sekisho-agg-TEST-allow-full-reply.elf"
READY = all(p is not None and p.is_file() for p in (REAL.wrapper_host, REAL.cpv_elf, TEST_AGG))


@pytest.mark.skipif(
    os.environ.get("SEKISHO_WRAPPER_EXECUTE") != "1", reason="opt-in: SEKISHO_WRAPPER_EXECUTE=1"
)
@pytest.mark.skipif(not READY, reason="sekisho-wrap, cpv.elf or the TEST aggregation ELF not built")
@pytest.mark.skipif(
    not (SMALL / "example.proof").is_file(), reason="FlashProve's accepted-proof example not found"
)
def test_real_host_execute_on_the_small_example(tmp_path: Path) -> None:
    """`sekisho-wrap execute` on FlashProve's small example commits the claim digest SPEC § 2.5 defines.

    Execute mode only: no proof, no spend. The example has e = T and y = 199, so it needs the host's
    test path (--allow-full-reply, the TEST aggregation ELF, the example's own token file as token.y).
    """
    cid = (SMALL / "ID.txt").read_text().strip()
    req = (SMALL / "example.req").read_bytes()
    want = claim_digest(model_id(cid), config_hash(SMALL / "config"), keccak256(req), 1)
    case = prepare_case(tmp_path / "case", SMALL / "config", SMALL / "ivk", req, SMALL / "example.proof", cid)
    (case / "token.y").write_bytes((SMALL / "example.y").read_bytes())
    cfg = REAL.with_overrides(agg_elf=TEST_AGG)
    res = Wrapper(cfg).execute(case, tmp_path / "run", want, extra=("--allow-full-reply",))
    assert res.claim_digest == want
