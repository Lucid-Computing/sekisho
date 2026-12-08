"""fixtures.py: the manifest and the fixtures backend, on synthetic manifests in a temp directory.

The repository's fixtures/manifest.json lists the M3 release and the M4 Sepolia release;
test_repository_manifest_* check it.
"""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
from test_features import MODEL_ID, fake_ctx
from test_prove import FAKE_VERIFY, config_dir, script

from sekisho.claim import config_hash
from sekisho.codec import REPO_ROOT, Verdict
from sekisho.config import Config
from sekisho.features import WithdrawalContext
from sekisho.fixtures import FixtureMissing, FixturesBackend, Manifest, ManifestError
from sekisho.prove import ProofFailed, VerifyError


def entry(name: str, kind: str, data: bytes, **extra: Any) -> dict[str, Any]:  # noqa: ANN401
    return {
        "name": name,
        "kind": kind,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
        "release_url": f"https://example.invalid/{name}",
        "made_by": {"command": "test"},
        **extra,
    }


def write_manifest(tmp: Path, entries: list[dict[str, Any]]) -> Path:
    p = tmp / "manifest.json"
    p.write_text(json.dumps({"artifacts": entries}))
    return p


def setup(
    tmp: Path, v: Verdict, with_proof: bool = True, with_wrap: bool = True, **extra: str
) -> tuple[Config, WithdrawalContext]:
    _, ctx = fake_ctx("sp1-groth16")
    arts = tmp / "artifacts"
    (arts / "proofs").mkdir(parents=True)
    req = ctx.requests[v].file_bytes
    (arts / "D9.req").write_bytes(req)
    entries = [entry("requests/D9.req", "request", req, **extra)]
    if with_proof:
        (arts / "proofs" / "D9.proof").write_bytes(b"flashprove proof")
        entries.append(entry("proofs/D9.proof", "proof", b"flashprove proof"))
    if with_wrap:
        (arts / "D9.wrapped-proof").write_bytes(b"groth16 bytes")
        entries.append(entry("D9.wrapped-proof", "wrapped-proof", b"groth16 bytes"))
    cfg = Config(manifest=write_manifest(tmp, entries), artifacts_dir=arts, work_dir=tmp)
    return cfg, ctx


def test_repository_manifest_loads() -> None:
    m = Manifest.load(REPO_ROOT / "fixtures" / "manifest.json")
    assert all(a.kind for a in m.artifacts)


M3_VERDICTS = {"D1": "CLEAN", "D2": "SUSPICIOUS", "D2-w1": "SUSPICIOUS", "D2-w2": "SUSPICIOUS"}
M3_VERDICTS |= {"D2-w3": "SUSPICIOUS", "D2-w4": "SUSPICIOUS"}


def test_repository_manifest_matches_the_proved_requests() -> None:
    """Each M3 request in the manifest is the committed request, with its proof and token file."""
    m = Manifest.load(REPO_ROOT / "fixtures" / "manifest.json")
    sums = {}
    for line in (REPO_ROOT / "fixtures" / "score-set" / "sha256sums.txt").read_text().splitlines():
        digest, name = line.split()
        sums[name.removesuffix(".req")] = digest
    names = [a.name for a in m.artifacts]
    assert len(names) == len(set(names)), "release asset names must be unique"
    for stem, verdict in M3_VERDICTS.items():
        req = m.request_by_sha256(sums[stem])
        assert req is not None and req.stem == stem and req.verdict == verdict
        for kind in ("proof", "token-file"):
            a = m.companion(stem, kind)
            assert a is not None and a.verdict == verdict
        y = m.companion(stem, "token-file")
        assert y is not None and y.sha256 == hashlib.sha256(bytes(4)).hexdigest()
    tags = ("m3-proofs-2026-12-04", "m4-sepolia-2026-12-08")
    for a in m.artifacts:
        tag = tags[1] if a.name.startswith(("sepolia-", "sekisho-gpu-20261207", "SHA256SUMS-m4")) else tags[0]
        assert a.release_url == f"https://github.com/Lucid-Computing/sekisho/releases/download/{tag}/{a.name}"
        assert a.made_by.get("commit", {}).get("flashprove") == "9e2bdd8ff5bf9c62f18263d7dac189b0400b260c"


def test_repository_manifest_matches_the_sepolia_requests() -> None:
    """Each Sepolia request in the manifest is the committed Sepolia request, with its proof and token file;
    D1 and D2 also have their wrapped proof (356 bytes, SP1 Groth16 circuit v6.1.0)."""
    m = Manifest.load(REPO_ROOT / "fixtures" / "manifest.json")
    sums = {}
    sepolia = REPO_ROOT / "fixtures" / "score-set" / "sepolia"
    for line in (sepolia / "sha256sums.txt").read_text().splitlines():
        digest, name = line.split()
        sums[name.removesuffix(".req")] = digest
    for stem, verdict in M3_VERDICTS.items():
        req = m.request_by_sha256(sums[stem])
        assert req is not None and req.stem == f"sepolia-{stem}" and req.verdict == verdict
        for kind in ("proof", "token-file"):
            a = m.companion(req.stem, kind)
            assert a is not None and a.verdict == verdict
        wrapped = m.companion(req.stem, "wrapped-proof")
        if stem in ("D1", "D2"):
            assert wrapped is not None and wrapped.verdict == verdict and wrapped.size == 356
            assert wrapped.made_by["commit"].get("sp1"), "wrapped proofs name their SP1 version"
        else:
            assert wrapped is None


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"kind": "picture"}, "unknown kind"),
        ({"sha256": "abc"}, "64 hex"),
        ({"size": -1}, "non-negative"),
        ({"verdict": "FLAG"}, "CLEAN or SUSPICIOUS"),
    ],
)
def test_manifest_validation(tmp_path: Path, change: dict[str, Any], message: str) -> None:
    e = {**entry("D1.proof", "proof", b"x"), **change}
    with pytest.raises(ManifestError, match=message):
        Manifest.load(write_manifest(tmp_path, [e]))
    e2 = copy.deepcopy(entry("D1.proof", "proof", b"x"))
    del e2["sha256"]
    with pytest.raises(ManifestError, match="lacks"):
        Manifest.load(write_manifest(tmp_path, [e2]))
    with pytest.raises(ManifestError, match="no manifest"):
        Manifest.load(tmp_path / "none.json")


def test_empty_manifest_fails_clearly(tmp_path: Path) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    cfg = Config(manifest=write_manifest(tmp_path, []))
    with pytest.raises(FixtureMissing, match="lists no artifacts"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")


def test_no_matching_request_fails_clearly(tmp_path: Path) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    cfg = Config(manifest=write_manifest(tmp_path, [entry("other.req", "request", b"another request")]))
    with pytest.raises(FixtureMissing, match="no precomputed proof for withdrawal 1"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")


@pytest.mark.parametrize("v", [Verdict.CLEAN, Verdict.SUSPICIOUS])
def test_verdict_comes_from_the_proved_request(tmp_path: Path, v: Verdict) -> None:
    cfg, ctx = setup(tmp_path, v)
    res = FixturesBackend(cfg).prove(ctx, tmp_path / "job")
    assert res.verdict == v and not res.mock
    assert res.wrapped_proof == b"groth16 bytes"
    assert res.proof_path is not None and res.proof_path.name == "D9.proof"
    assert any("cp_verify not configured" in n for n in res.notes)


def test_proof_without_wrap_must_pass_cp_verify(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg, ctx = setup(tmp_path, Verdict.CLEAN, with_wrap=False)
    with pytest.raises(VerifyError, match="SEKISHO_CP_VERIFY"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")
    monkeypatch.setenv("FAKE_VERIFY", "yes")
    cdir = config_dir(tmp_path)
    cfg = cfg.with_overrides(
        cp_verify=script(tmp_path / "cp_verify", FAKE_VERIFY),
        fp_config_dir=cdir,
        fp_ivk_dir=tmp_path,
        commitment_id=MODEL_ID.hex(),
    )
    from dataclasses import replace

    ctx = replace(ctx, epoch=replace(ctx.epoch, config_hash=config_hash(cdir)))
    res = FixturesBackend(cfg).prove(ctx, tmp_path / "job")
    assert res.verify is not None and res.verify.accepted and res.wrapped_proof is None


def test_missing_local_file_names_the_release(tmp_path: Path) -> None:
    cfg, ctx = setup(tmp_path, Verdict.CLEAN)
    (tmp_path / "artifacts" / "D9.wrapped-proof").unlink()
    with pytest.raises(FixtureMissing, match=r"example\.invalid/D9\.wrapped-proof"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")


def test_changed_local_file_is_refused(tmp_path: Path) -> None:
    cfg, ctx = setup(tmp_path, Verdict.CLEAN)
    (tmp_path / "artifacts" / "D9.wrapped-proof").write_bytes(b"groth16 byteS")
    with pytest.raises(ProofFailed, match="sha256"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")


def test_declared_verdict_must_agree(tmp_path: Path) -> None:
    cfg, ctx = setup(tmp_path, Verdict.CLEAN, verdict="SUSPICIOUS")
    with pytest.raises(ProofFailed, match="says SUSPICIOUS"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")


def test_request_without_proof(tmp_path: Path) -> None:
    cfg, ctx = setup(tmp_path, Verdict.CLEAN, with_proof=False, with_wrap=False)
    with pytest.raises(FixtureMissing, match="no `proof` or `wrapped-proof`"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")


def test_both_candidates_listed_is_inconsistent(tmp_path: Path) -> None:
    _, ctx = fake_ctx("sp1-groth16")
    entries = [entry(f"{v.name}.req", "request", ctx.requests[v].file_bytes) for v in ctx.requests]
    cfg = Config(manifest=write_manifest(tmp_path, entries))
    with pytest.raises(ProofFailed, match="both candidate"):
        FixturesBackend(cfg).prove(ctx, tmp_path / "job")
