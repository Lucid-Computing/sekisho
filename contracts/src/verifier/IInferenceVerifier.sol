// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title IInferenceVerifier
/// @notice The interface the gate calls to check a proof of a claim. SPEC § 2.6.
interface IInferenceVerifier {
    /// @notice True only if `proof` shows that the pinned FlashProve verifier accepted the claim `claimDigest`.
    /// @param claimDigest The claim digest computed by the gate.
    /// @param proof Route-specific proof bytes.
    /// @return True if the proof is valid for this claim.
    function verify(bytes32 claimDigest, bytes calldata proof) external view returns (bool);

    /// @notice Short label shown in events and the UI: "mock", "sp1-groth16".
    /// @return The route label.
    function route() external view returns (bytes32);
}
