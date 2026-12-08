// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {Features, Verdict} from "../../src/gate/SekishoTypes.sol";

/// @notice Test-only codec whose reported template hash can change after deployment. A real codec is
/// immutable; this one checks that SekishoConfig and SekishoGate recheck the template hash.
contract MutableCodec is IPromptCodec {
    bytes32 public reported;

    constructor(bytes32 h) {
        reported = h;
    }

    function setReported(bytes32 h) external {
        reported = h;
    }

    function templateHash() external view returns (bytes32) {
        return reported;
    }

    function requestTokens(uint256, address, uint256, Features calldata, Verdict)
        external
        pure
        returns (uint32[] memory tokens, uint32 r, uint32 e)
    {
        tokens = new uint32[](1024);
        return (tokens, 1, 3);
    }

    function requestHash(uint256 chainId, address gate, uint256 id, Features calldata f, Verdict v)
        external
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(chainId, gate, id, f, v));
    }
}
