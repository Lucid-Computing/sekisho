"""The claim: modelId, configHash, requestHash, claimDigest. SPEC § 2.4 and § 2.5.

Cross-checks:
- against the gate's `claimDigestOf`, through `contracts/test/claim/ClaimVector.s.sol` run in forge's
  simulation (needs forge; fails without it unless SEKISHO_SKIP_DIFFERENTIAL=1, like the differential test);
- against the Rust implementation in the aggregation guest (`wrapper/core/src/claim.rs`), by a fixed vector
  that `wrapper/core` asserts too;
- against FlashProve's small example, when SEKISHO_FLASHPROVE points at the pinned FlashProve checkout.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest
from conftest import CONTRACTS, _tool

from sekisho import claim
from sekisho.claim import CLAIM_TAG, claim_digest, config_hash, config_hash_bytes, model_id, request_hash
from sekisho.codec import keccak256

SMALL_ID = "79a5a2bc7a469b40df73dedf40abeb740671e8ae8077738bd3743897aeb22183"

# Fixed vector, shared with wrapper/core/src/claim.rs (`cross_language_vector`).
VECTOR = {
    "policy_txt": b"policy",
    "kl_bin": b"\x00\x01",
    "layout_txt": b"",
    "request": bytes(range(12)),
    "config_hash": "8923b632ed33f612eed5514cca564ba9ebc8eb0accbdc781577f4d047f614b30",
    "request_hash": "e46410456fec1d54361b354ae212982a2876e6e16d3fabc90318018823eb91be",
    "claim_digest": "8262d14633ec516556be732d59d1aa29fd698d595d5e84b4e38bde51d687219f",
}

# FlashProve 9e2bdd8 examples/accepted-proof. The aggregation guest commits this digest in SP1 execute mode
# (wrapper/README.md, Tests).
SMALL = {
    "config_hash": "d3a86b522b19aafd5b9219ef8c9c34764a5fdca4c5410a1a6a70af04d79a5892",
    "request_hash": "ef8d563a63e17190aba484c8a8c1566ab732229673fdfeff5858e2ad210ba06c",
    "claim_digest": "90b9ff7bc3f01f82f89961f15b0233db4fffb369dfa818c28279373f3e204daf",
}


def test_claim_tag() -> None:
    assert CLAIM_TAG == keccak256(b"sekisho.claim.v1")
    assert CLAIM_TAG.hex() == "30c77eb7131827b553c81f1c78bc9c4584e2e393d7ce32f226f69e138ae9acd7"


def test_model_id_reads_the_hex_left_to_right() -> None:
    mid = model_id(SMALL_ID)
    assert mid[0] == 0x79 and mid[31] == 0x83 and len(mid) == 32
    assert model_id(SMALL_ID.upper()) == mid
    assert model_id("0x" + SMALL_ID + "\n") == mid
    for bad in (SMALL_ID[:-1], SMALL_ID + "0", "g" * 64, ""):
        with pytest.raises(ValueError):
            model_id(bad)


def test_config_hash_prefixes_each_file_with_its_length() -> None:
    a, b, c = b"ab", b"c", b""
    assert config_hash_bytes(a, b, c) == keccak256(
        (2).to_bytes(8, "big") + a + (1).to_bytes(8, "big") + b + (0).to_bytes(8, "big") + c
    )
    # Moving a byte across a file boundary changes the hash; plain concatenation would not.
    assert config_hash_bytes(b"ab", b"c", b"") != config_hash_bytes(b"a", b"bc", b"")
    assert config_hash_bytes(b"", b"x", b"") != config_hash_bytes(b"x", b"", b"")


def test_config_hash_reads_the_files_in_order(tmp_path: Path) -> None:
    (tmp_path / "policy.txt").write_bytes(b"p")
    (tmp_path / "KL.bin").write_bytes(b"k")
    (tmp_path / "layout.txt").write_bytes(b"l")
    assert config_hash(tmp_path) == config_hash_bytes(b"p", b"k", b"l")
    assert config_hash(tmp_path) != config_hash_bytes(b"k", b"p", b"l")


def test_claim_digest_is_abi_encode_of_five_words() -> None:
    m, c, r = b"\x01" * 32, b"\x02" * 32, b"\x03" * 32
    want = keccak256(CLAIM_TAG + m + c + r + (1).to_bytes(32, "big"))
    assert claim_digest(m, c, r) == want == claim_digest(m, c, r, 1)
    assert claim_digest(m, c, r, 2) != want
    assert claim_digest(c, m, r) != want
    with pytest.raises(ValueError):
        claim_digest(m[:31], c, r)
    with pytest.raises(ValueError):
        claim_digest(m, c, r, 256)


def test_cross_language_vector() -> None:
    ch = config_hash_bytes(VECTOR["policy_txt"], VECTOR["kl_bin"], VECTOR["layout_txt"])
    rh = request_hash(VECTOR["request"])
    assert ch.hex() == VECTOR["config_hash"]
    assert rh.hex() == VECTOR["request_hash"]
    assert claim_digest(model_id(SMALL_ID), ch, rh).hex() == VECTOR["claim_digest"]


def test_cli_prints_the_digest(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    cfg = tmp_path / "config"
    cfg.mkdir()
    for name, data in zip(
        claim.CONFIG_FILES, (VECTOR["policy_txt"], VECTOR["kl_bin"], VECTOR["layout_txt"]), strict=True
    ):
        (cfg / name).write_bytes(data)
    req = tmp_path / "r.req"
    req.write_bytes(VECTOR["request"])
    assert claim.main(["digest", "--config", str(cfg), "--request", str(req), "--id", SMALL_ID]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["claim_digest"] == "0x" + VECTOR["claim_digest"]
    assert out["model_id"] == "0x" + SMALL_ID
    assert out["policy"] == 1


def test_flashprove_small_example() -> None:
    root = os.environ.get("SEKISHO_FLASHPROVE")
    if not root:
        pytest.skip("SEKISHO_FLASHPROVE is not set (path to the pinned FlashProve checkout)")
    ex = Path(root) / "examples" / "accepted-proof"
    ch = config_hash(ex / "config")
    rh = request_hash((ex / "example.req").read_bytes())
    mid = model_id((ex / "ID.txt").read_text())
    assert ch.hex() == SMALL["config_hash"]
    assert rh.hex() == SMALL["request_hash"]
    assert claim_digest(mid, ch, rh).hex() == SMALL["claim_digest"]


def _forge_vector(mid: bytes, ch: bytes) -> dict[str, str]:
    forge = _tool("forge")
    if forge is None:
        if os.environ.get("SEKISHO_SKIP_DIFFERENTIAL") == "1":
            pytest.skip("forge not found and SEKISHO_SKIP_DIFFERENTIAL=1")
        pytest.fail("forge not found (install Foundry, or set SEKISHO_SKIP_DIFFERENTIAL=1)")
    cmd = [
        forge,
        "script",
        "test/claim/ClaimVector.s.sol",
        "--tc",
        "ClaimVector",
        "--sig",
        "run(bytes32,bytes32)",
    ]
    cmd += ["0x" + mid.hex(), "0x" + ch.hex(), "--json"]
    out = subprocess.run(cmd, cwd=CONTRACTS, capture_output=True, text=True, timeout=600, check=False)
    assert out.returncode == 0, out.stderr[-2000:]
    for line in out.stdout.splitlines():
        if line.startswith("{") and '"returns"' in line:
            d = json.loads(line)
            assert d["success"] is True
            return {k: v["value"] for k, v in d["returns"].items()}
    raise AssertionError("no returns in forge script output")


def test_matches_the_gate_claim_digest() -> None:
    mid = model_id(SMALL_ID)
    ch = bytes.fromhex(SMALL["config_hash"])
    got = _forge_vector(mid, ch)
    for rh_key, digest_key in (("rhClean", "digestClean"), ("rhSuspicious", "digestSuspicious")):
        rh = bytes.fromhex(got[rh_key][2:])
        assert "0x" + claim_digest(mid, ch, rh).hex() == got[digest_key]
    assert got["digestClean"] != got["digestSuspicious"]
    # A different configHash gives a different gate digest, and claim.py follows it.
    ch2 = bytes.fromhex(VECTOR["config_hash"])
    got2 = _forge_vector(mid, ch2)
    rh = bytes.fromhex(got2["rhClean"][2:])
    assert "0x" + claim_digest(mid, ch2, rh).hex() == got2["digestClean"] != got["digestClean"]
