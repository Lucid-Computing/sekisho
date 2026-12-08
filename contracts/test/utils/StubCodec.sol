// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {Features, Verdict} from "../../src/gate/SekishoTypes.sol";

/// @title StubCodec
/// @notice Test-only IPromptCodec. Not the real template: it stands in until the real PromptCodec lands.
/// @dev Tokens 0..7 hold `seed`, the keccak of every input and the template hash, read as eight
/// little-endian uint32 words, so the request file starts with the 32 seed bytes. Tokens 8..T-1 are a
/// fixed filler. Any change in chain id, gate, withdrawal id, any feature field, the verdict or the template
/// hash changes every request hash. `requestHash` hashes the exact request file bytes: T tokens, r, e, each
/// uint32 little-endian (4 * (T + 2) bytes), as SPEC § 2.3 defines.
contract StubCodec is IPromptCodec {
    /// @notice Number of tokens in a request.
    uint256 public constant T = 1024;
    /// @notice Filler token id.
    uint32 public constant FILLER = 200_005;
    /// @notice Range start.
    uint32 public constant R = 1020;
    /// @notice Range end (exclusive), less than T.
    uint32 public constant E = 1022;

    bytes32 internal immutable _templateHash;

    /// @notice `Verdict.None` was passed.
    error InvalidVerdict();

    /// @param templateHash_ The template hash this stub reports and mixes into every request.
    constructor(bytes32 templateHash_) {
        _templateHash = templateHash_;
    }

    /// @inheritdoc IPromptCodec
    function templateHash() external view returns (bytes32) {
        return _templateHash;
    }

    /// @inheritdoc IPromptCodec
    function requestTokens(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (uint32[] memory tokens, uint32 r, uint32 e) {
        bytes32 s = _seed(chainId, gate, withdrawalId, features, verdict);
        tokens = new uint32[](T);
        for (uint256 i; i < 8; ++i) {
            // Little-endian word i of the seed bytes.
            uint32 be = uint32(uint256(s) >> (224 - 32 * i));
            tokens[i] = _swap(be);
        }
        for (uint256 i = 8; i < T; ++i) {
            tokens[i] = FILLER;
        }
        return (tokens, R, E);
    }

    /// @inheritdoc IPromptCodec
    function requestHash(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (bytes32 h) {
        bytes32 s = _seed(chainId, gate, withdrawalId, features, verdict);
        uint256 fillerLe = _swap(FILLER);
        uint256 pattern;
        for (uint256 i; i < 8; ++i) {
            pattern = (pattern << 32) | fillerLe;
        }
        uint256 tail = (uint256(_swap(R)) << 224) | (uint256(_swap(E)) << 192);
        uint256 len = 4 * (T + 2); // 4104
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, s)
            // Tokens 8..T-1: 1016 * 4 = 4064 bytes = 127 words of the filler pattern.
            for { let o := 32 } lt(o, 4096) { o := add(o, 32) } { mstore(add(p, o), pattern) }
            mstore(add(p, 4096), tail)
            h := keccak256(p, len)
        }
    }

    function _seed(uint256 chainId, address gate, uint256 withdrawalId, Features calldata f, Verdict verdict)
        internal
        view
        returns (bytes32)
    {
        if (verdict == Verdict.None) revert InvalidVerdict();
        return keccak256(abi.encode(_templateHash, chainId, gate, withdrawalId, f, verdict));
    }

    function _swap(uint32 x) internal pure returns (uint32) {
        return (x >> 24) | ((x >> 8) & 0xff00) | ((x << 8) & 0xff0000) | (x << 24);
    }
}
