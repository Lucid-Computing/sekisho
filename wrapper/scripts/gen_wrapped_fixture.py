"""Write the Solidity fixture library for one real wrapped proof (M4 task 5).

Usage: python3 -I wrapper/scripts/gen_wrapped_fixture.py WRAPPED_JSON OUT_SOL LIBRARY_NAME

WRAPPED_JSON is the `wrapped.json` that `sekisho-wrap prove` writes in its output folder. The library holds the
program key, the claim digest and the proof bytes; contracts/test/verifier/RealWrap.t.sol uses it.
"""

from __future__ import annotations

import json
import sys

PRODUCTION_VKEY = "0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a"
SELECTOR_V610 = "0x4388a21c"


def main(src: str, out: str, name: str) -> None:
    with open(src) as fh:
        f = json.load(fh)
    for k in ("program_vkey", "claim_digest", "public_values", "proof"):
        if not (isinstance(f[k], str) and f[k].startswith("0x")):
            raise SystemExit(f"{k}: not a 0x hex string")
    if f["public_values"] != f["claim_digest"]:
        raise SystemExit("public values must be abi.encode(claimDigest)")
    if f["program_vkey"] != PRODUCTION_VKEY:
        raise SystemExit(f"program key {f['program_vkey']} is not the production key {PRODUCTION_VKEY}")
    proof = f["proof"][2:]
    if len(proof) // 2 != f["proof_bytes"] or not proof.startswith(SELECTOR_V610[2:]):
        raise SystemExit("proof length or selector does not match the v6.1.0 Groth16 verifier")
    chunks = [proof[i : i + 96] for i in range(0, len(proof), 96)]
    lines = ",\n".join(f'            hex"{c}"' for c in chunks)
    sol = f"""// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title {name}
/// @notice A real SP1 Groth16 proof (circuit v6.1.0) of the production aggregation guest sekisho-agg.elf over the
/// four cpv.elf stage proofs of one FlashProve call on the real Maverick weights.
/// @dev Generated from wrapped.json by wrapper/scripts/gen_wrapped_fixture.py. Do not edit by hand.
/// Aggregation ELF sha256 {f["agg_elf_sha256"]}, stage ELF sha256 {f["cpv_elf_sha256"]},
/// request sha256 {f["request_sha256"]}.
library {name} {{
    bytes32 internal constant VKEY = {f["program_vkey"]};
    bytes32 internal constant DIGEST = {f["claim_digest"]};
    bytes4 internal constant SELECTOR = {SELECTOR_V610};
    uint256 internal constant PROOF_LENGTH = {f["proof_bytes"]};

    function proof() internal pure returns (bytes memory) {{
        return bytes.concat(
{lines}
        );
    }}
}}
"""
    with open(out, "w") as fh:
        fh.write(sol)
    print(out)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2], sys.argv[3])
