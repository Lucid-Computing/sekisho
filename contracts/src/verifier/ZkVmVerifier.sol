// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {IInferenceVerifier} from "./IInferenceVerifier.sol";
import {ISP1Verifier} from "sp1-contracts/ISP1Verifier.sol";

/// @title ZkVmVerifier
/// @notice The SP1 Groth16 proof route. SPEC § 2.6. `proof` is an SP1 Groth16 proof of the guest program
/// named by `PROGRAM_VKEY`, whose only public value is `abi.encode(claimDigest)`. The guest commits that value
/// only after the pinned FlashProve verifier accepted the claim, so an accepted proof shows that it did.
/// @dev Both values are immutable. A new guest means a new ZkVmVerifier, swapped in through a delayed
/// SekishoConfig epoch. The constructor checks only that both are non-zero, not that `SP1_VERIFIER` holds code:
/// Deploy.s.sol creates this contract before the SP1 verifier to keep the gate's deterministic address, and
/// checks the SP1 verifier's address afterwards.
contract ZkVmVerifier is IInferenceVerifier {
    /// @notice The SP1 on-chain verifier: SP1's Groth16 verifier for one circuit version, or its gateway.
    ISP1Verifier public immutable SP1_VERIFIER;
    /// @notice The SP1 verifying key of the guest program, as bytes32 (`vk.bytes32()` in the SP1 SDK).
    bytes32 public immutable PROGRAM_VKEY;

    /// @notice The SP1 verifier address is zero.
    error ZeroSp1Verifier();
    /// @notice The program key is zero.
    error ZeroProgramVKey();

    /// @param sp1Verifier The SP1 on-chain verifier (ISP1Verifier). Must be non-zero.
    /// @param programVKey The guest program's SP1 verifying key. Must be non-zero.
    constructor(ISP1Verifier sp1Verifier, bytes32 programVKey) {
        if (address(sp1Verifier) == address(0)) revert ZeroSp1Verifier();
        if (programVKey == bytes32(0)) revert ZeroProgramVKey();
        SP1_VERIFIER = sp1Verifier;
        PROGRAM_VKEY = programVKey;
    }

    /// @notice True only if `proof` is an SP1 proof, accepted by `SP1_VERIFIER`, that the program `PROGRAM_VKEY`
    /// ran and committed exactly `abi.encode(claimDigest)` as its public values.
    /// @dev Returns false, and does not revert, when the SP1 verifier reverts for any reason: wrong program key,
    /// wrong public values, a changed proof byte, a proof for another circuit version (wrong selector), a short
    /// or empty proof, or the call running out of gas. The gate turns false into `ProofRejected`. One case still
    /// reverts: if `SP1_VERIFIER` has no code, Solidity's own check before the call reverts in this contract, where
    /// try/catch cannot catch it. Either way the gate's state is unchanged. Gas: a changed proof byte can put a
    /// point off the curve, and a failing BN254 precompile uses all the gas it was given. The 1/64 of the gas kept
    /// back by the call is enough to return false and let the gate revert, but such a refusal costs most of the
    /// transaction's gas limit.
    /// @param claimDigest The claim digest computed by the gate.
    /// @param proof The SP1 proof bytes (for Groth16: the 4-byte verifier selector, then the encoded proof).
    /// @return True if the SP1 verifier accepts the proof for this claim.
    function verify(bytes32 claimDigest, bytes calldata proof) external view returns (bool) {
        try SP1_VERIFIER.verifyProof(PROGRAM_VKEY, abi.encode(claimDigest), proof) {
            return true;
        } catch {
            return false;
        }
    }

    /// @inheritdoc IInferenceVerifier
    function route() external pure returns (bytes32) {
        return "sp1-groth16";
    }
}
