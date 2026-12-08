// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Features, Verdict} from "./SekishoTypes.sol";

/// @title IPromptCodec
/// @notice Builds the FlashProve request for one withdrawal and one verdict from token ids. SPEC § 2.3.
/// @dev The gate depends on this interface only, never on a concrete codec.
interface IPromptCodec {
    /// @notice The T token ids of the request and its range r:e.
    /// @param chainId Chain id written into the domain separator.
    /// @param gate Gate address written into the domain separator.
    /// @param withdrawalId Withdrawal id written into the domain separator.
    /// @param features Features stored by the gate at queue time.
    /// @param verdict Clean or Suspicious; reverts on None.
    /// @return tokens The T token ids.
    /// @return r First position of the checked range.
    /// @return e End of the checked range (exclusive).
    function requestTokens(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (uint32[] memory tokens, uint32 r, uint32 e);

    /// @notice keccak256 of the exact request file bytes: T tokens, r, e, each a uint32 little-endian word.
    /// @param chainId Chain id written into the domain separator.
    /// @param gate Gate address written into the domain separator.
    /// @param withdrawalId Withdrawal id written into the domain separator.
    /// @param features Features stored by the gate at queue time.
    /// @param verdict Clean or Suspicious; reverts on None.
    /// @return The request hash.
    function requestHash(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external view returns (bytes32);

    /// @notice Hash identifying the frozen template this codec embeds.
    /// @return The template hash.
    function templateHash() external view returns (bytes32);
}
