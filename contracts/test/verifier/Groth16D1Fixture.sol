// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title Groth16D1Fixture
/// @notice A real SP1 Groth16 proof (SP1 SDK 6.10.0, circuit v6.1.0) of the tiny test guest,
/// which commits abi.encode(digest) and checks nothing else. Not a FlashProve proof.
/// @dev Generated from test/verifier/fixtures/groth16-d1.json by sekisho-deps/sp1-tiny/tools/gen_sol.py. Do not edit by hand.
/// Guest ELF sha256 d0aa473512923c64e8666d93c6cdc62861dfd49fabc82c0a5b22879e1452ccac.
library Groth16D1Fixture {
    bytes32 internal constant VKEY = 0x004f2b2ffa8457b6a561db7e86d80b17c4ba2c5cc21553e373bf1eedd0b70310;
    bytes32 internal constant DIGEST = 0xa99cf4f6fca578a1cae8d70310e89b584190cb471bc3167722342a215d69d6a8;
    bytes4 internal constant SELECTOR = 0x4388a21c;
    uint256 internal constant PROOF_LENGTH = 356;

    function proof() internal pure returns (bytes memory) {
        return bytes.concat(
            hex"4388a21c0000000000000000000000000000000000000000000000000000000000000000002f850ee998974d6cc00e50",
            hex"cd0814b098c05bfade466d28573240d057f2535200000000000000000000000000000000000000000000000000000000",
            hex"00000000040a44cb0e1d3952a7c7ddbb64c0b27acdd5ad6668f19dce120e2cf7e6fa38b52975cfbf5d068e4a596e6a02",
            hex"2d8288ec0b7251078001de6450064dd71697d2be0457e9be1e5a6d4956852231bc70b962ff90003f39eb9e3b7e126f2a",
            hex"a4c900cc11b13ea2dec71d80d03861a682ddad8b12ebd65807d904612cbb555347f9609a280484a39941a5c0a9e11ab1",
            hex"746792b734b81364e4b00476b6e1116dd1b47c553052c3f20b0367ced9c5c162da35c79b2d7b2700772bbf4c400ecb8b",
            hex"5b7931490a9fc9c0828b5d1e490e26686ed0d626aa67c262bd04c1252db39a3f201567d11e11a1195d5720961dbf480f",
            hex"1e225bff725afc8fd767d2319f957f89ebbe4dad"
        );
    }
}
