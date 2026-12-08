// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IInferenceVerifier} from "./IInferenceVerifier.sol";

/// @title MockVerifier
/// @notice Test and local-demo verifier. It checks no proof. SPEC § 2.6.
/// @dev Refuses to deploy on any chain but Anvil (31337). Deploy.s.sol refuses it too.
/// Modes: RejectAll (default), AcceptAll, AcceptExpected (accepts exactly one digest), Revert.
/// AcceptExpected models "a valid proof of one claim", so binding tests are meaningful.
contract MockVerifier is IInferenceVerifier {
    /// @notice Anvil's chain id, the only chain this contract deploys on.
    uint256 public constant ANVIL_CHAIN_ID = 31337;

    /// @notice How `verify` answers.
    enum Mode {
        RejectAll,
        AcceptAll,
        AcceptExpected,
        Revert
    }

    /// @notice Current mode.
    Mode public mode;
    /// @notice The one digest accepted in AcceptExpected mode.
    bytes32 public expected;

    /// @notice `verify` was called in Revert mode.
    error MockRevert();
    /// @notice Deployment outside Anvil.
    error NotAnvil(uint256 chainId);

    constructor() {
        if (block.chainid != ANVIL_CHAIN_ID) revert NotAnvil(block.chainid);
    }

    /// @notice Set the mode.
    /// @param m The mode.
    function setMode(Mode m) external {
        mode = m;
    }

    /// @notice Accept exactly `digest` from now on (AcceptExpected mode).
    /// @param digest The claim digest a "valid proof" binds.
    function setExpected(bytes32 digest) external {
        expected = digest;
        mode = Mode.AcceptExpected;
    }

    /// @inheritdoc IInferenceVerifier
    function verify(bytes32 claimDigest, bytes calldata) external view returns (bool) {
        Mode m = mode;
        if (m == Mode.AcceptAll) return true;
        if (m == Mode.AcceptExpected) return claimDigest == expected;
        if (m == Mode.Revert) revert MockRevert();
        return false;
    }

    /// @inheritdoc IInferenceVerifier
    function route() external pure returns (bytes32) {
        return "mock";
    }
}
