// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {Features, Verdict} from "../../src/gate/SekishoTypes.sol";

/// @title OneTokenCodec
/// @notice Test-only codec: the real PromptCodec with exactly one template token changed.
/// @dev Wraps a PromptCodec and replaces the prompt token at `pos` with `token` in every request, and in the
/// canonical template it hashes. Every other byte of the request file is the real codec's. Used by the
/// "one template token" negative control (SPEC § 7, Bindings).
contract OneTokenCodec is IPromptCodec {
    /// @notice The real codec this one copies.
    PromptCodec public immutable base;
    /// @notice The template position that differs.
    uint256 public immutable pos;
    /// @notice The token written at `pos`.
    uint32 public immutable token;

    bytes32 private immutable TEMPLATE_HASH;

    /// @notice `pos` is not a fixed template token, or `token` equals the real one there.
    error NotATemplateChange(uint256 pos);

    /// @param base_ The real PromptCodec.
    /// @param pos_ A prompt position below P that holds a fixed template token (not a field slot).
    /// @param token_ The replacement token id; must differ from the real one.
    constructor(PromptCodec base_, uint256 pos_, uint32 token_) {
        base = base_;
        pos = pos_;
        token = token_;
        bytes memory canon = base_.canonicalTemplate();
        // The canonical template ends with the P prompt tokens, field slots zero.
        uint256 promptStart = canon.length - 4 * _p();
        uint256 off = promptStart + 4 * pos_;
        uint32 old = _readLe(canon, off);
        if (pos_ >= _p() || old == 0 || old == token_) revert NotATemplateChange(pos_);
        _writeLe(canon, off, token_);
        TEMPLATE_HASH = keccak256(canon);
    }

    /// @inheritdoc IPromptCodec
    function templateHash() external view returns (bytes32) {
        return TEMPLATE_HASH;
    }

    /// @inheritdoc IPromptCodec
    function requestTokens(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (uint32[] memory tokens, uint32 r, uint32 e) {
        (tokens, r, e) = base.requestTokens(chainId, gate, withdrawalId, features, verdict);
        tokens[pos] = token;
    }

    /// @inheritdoc IPromptCodec
    function requestHash(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (bytes32) {
        bytes memory file = base.requestFile(chainId, gate, withdrawalId, features, verdict);
        _writeLe(file, 4 * pos, token);
        return keccak256(file);
    }

    function _p() private view returns (uint256) {
        (, uint32 r,) = base.requestTokens(1, address(0), 1, Features(0, 0, 0, 0, 0, false), Verdict.Clean);
        return uint256(r) + 1;
    }

    function _readLe(bytes memory b, uint256 off) private pure returns (uint32 v) {
        v = uint32(uint8(b[off])) | (uint32(uint8(b[off + 1])) << 8) | (uint32(uint8(b[off + 2])) << 16)
            | (uint32(uint8(b[off + 3])) << 24);
    }

    function _writeLe(bytes memory b, uint256 off, uint32 v) private pure {
        b[off] = bytes1(uint8(v));
        b[off + 1] = bytes1(uint8(v >> 8));
        b[off + 2] = bytes1(uint8(v >> 16));
        b[off + 3] = bytes1(uint8(v >> 24));
    }
}
