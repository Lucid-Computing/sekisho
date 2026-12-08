"""The Sekisho claim: modelId, configHash, requestHash and claimDigest. SPEC § 2.4 and § 2.5.

Mirrors the gate's `claimDigestOf` and the aggregation guest (`wrapper/core/src/claim.rs`), which commits
the same digest after the FlashProve verifier accepted the files.

- `modelId`: the 32 bytes written by the 64 hex digits of the FlashProve commitment ID, read left to
  right (the first two digits are byte 0). `cp_verify` prints the ID as eight 32-bit words, each as
  `%08x`, so this is the order it prints. It treats capital hex letters as small ones; so does this.
- `configHash`: keccak256 over, for `policy.txt`, `KL.bin` and `layout.txt` in that order, the file's
  length as a uint64 big-endian (8 bytes) followed by its bytes. In Solidity:
  `keccak256(abi.encodePacked(uint64(a.length), a, uint64(b.length), b, uint64(c.length), c))`.
- `requestHash`: keccak256 of the exact request file bytes (`codec.request_file_bytes`).
- `claimDigest`: `keccak256(abi.encode(keccak256("sekisho.claim.v1"), modelId, configHash, requestHash,
  uint8 policy))`, five 32-byte words. Policy 1 is exact match, the only one Sekisho accepts.

Command line: `python -m sekisho.claim digest --config DIR --request FILE --id HEX` prints the four values
and the digest as JSON.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from sekisho.codec import keccak256

CLAIM_TAG = keccak256(b"sekisho.claim.v1")
POLICY_EXACT_MATCH = 1
CONFIG_FILES = ("policy.txt", "KL.bin", "layout.txt")
_HEX = set("0123456789abcdef")


def config_hash_bytes(policy_txt: bytes, kl_bin: bytes, layout_txt: bytes) -> bytes:
    """configHash of the three configuration files' bytes."""
    packed = b"".join(len(f).to_bytes(8, "big") + f for f in (policy_txt, kl_bin, layout_txt))
    return keccak256(packed)


def config_hash(config_dir: Path | str) -> bytes:
    """configHash of `policy.txt`, `KL.bin` and `layout.txt` in `config_dir`."""
    d = Path(config_dir)
    policy_txt, kl_bin, layout_txt = ((d / n).read_bytes() for n in CONFIG_FILES)
    return config_hash_bytes(policy_txt, kl_bin, layout_txt)


def model_id(commitment_id: str) -> bytes:
    """modelId (bytes32) from a commitment ID's 64 hex digits. Allows `0x` and surrounding whitespace."""
    s = commitment_id.strip().lower()
    s = s.removeprefix("0x")
    if len(s) != 64 or not set(s) <= _HEX:
        raise ValueError(f"a commitment ID has 64 hex digits, got {commitment_id!r}")
    return bytes.fromhex(s)


def request_hash(request: bytes) -> bytes:
    """keccak256 of the request file."""
    return keccak256(request)


def claim_digest(
    model_id: bytes, config_hash: bytes, request_hash: bytes, policy: int = POLICY_EXACT_MATCH
) -> bytes:
    """keccak256(abi.encode(CLAIM_TAG, modelId, configHash, requestHash, uint8 policy))."""
    for name, v in (("model_id", model_id), ("config_hash", config_hash), ("request_hash", request_hash)):
        if len(v) != 32:
            raise ValueError(f"{name} must be 32 bytes, got {len(v)}")
    if not 0 <= policy <= 255:
        raise ValueError(f"policy is a uint8, got {policy}")
    return keccak256(CLAIM_TAG + model_id + config_hash + request_hash + policy.to_bytes(32, "big"))


def _hex(b: bytes) -> str:
    return "0x" + b.hex()


def main(argv: list[str] | None = None) -> int:
    """Print modelId, configHash, requestHash, policy and claimDigest as JSON."""
    p = argparse.ArgumentParser(prog="python -m sekisho.claim", description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser(
        "digest", help="the claim digest of a configuration directory, a request file and an ID"
    )
    d.add_argument("--config", required=True, type=Path, help="directory with policy.txt, KL.bin, layout.txt")
    d.add_argument("--request", required=True, type=Path, help="the FlashProve request file")
    d.add_argument("--id", required=True, help="the commitment ID, 64 hex digits")
    d.add_argument("--policy", type=int, default=POLICY_EXACT_MATCH)
    a = p.parse_args(argv)
    mid = model_id(a.id)
    ch = config_hash(a.config)
    rh = request_hash(a.request.read_bytes())
    out = {
        "model_id": _hex(mid),
        "config_hash": _hex(ch),
        "request_hash": _hex(rh),
        "policy": a.policy,
        "claim_digest": _hex(claim_digest(mid, ch, rh, a.policy)),
    }
    json.dump(out, sys.stdout, indent=1)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
