// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ISP1Verifier} from "sp1-contracts/ISP1Verifier.sol";
import {SP1MockVerifier} from "sp1-contracts/SP1MockVerifier.sol";
import {ZkVmVerifier} from "../../src/verifier/ZkVmVerifier.sol";
import {IInferenceVerifier} from "../../src/verifier/IInferenceVerifier.sol";

/// @notice An SP1 verifier that accepts exactly one (program key, public values, proof) triple and reverts with a
/// custom error otherwise. It stands in for a real proof of one claim.
contract StrictSP1Verifier is ISP1Verifier {
    bytes32 internal immutable _vkey;
    bytes32 internal immutable _publicValuesHash;
    bytes32 internal immutable _proofHash;

    error Refused();

    constructor(bytes32 vkey, bytes memory publicValues, bytes memory proof) {
        _vkey = vkey;
        _publicValuesHash = keccak256(publicValues);
        _proofHash = keccak256(proof);
    }

    function verifyProof(bytes32 programVKey, bytes calldata publicValues, bytes calldata proofBytes) external view {
        if (programVKey != _vkey || keccak256(publicValues) != _publicValuesHash || keccak256(proofBytes) != _proofHash)
        {
            revert Refused();
        }
    }
}

/// @notice An SP1 verifier that reverts with no data, and one that burns all its gas.
contract BareRevertSP1Verifier is ISP1Verifier {
    function verifyProof(bytes32, bytes calldata, bytes calldata) external pure {
        revert();
    }
}

contract GasBurnSP1Verifier is ISP1Verifier {
    function verifyProof(bytes32, bytes calldata, bytes calldata) external pure {
        while (true) {}
    }
}

/// @notice ZkVmVerifier logic against SP1's own SP1MockVerifier and stand-ins. The real Groth16 verifier and a real
/// proof are in ZkVmVerifierGroth16.t.sol.
contract ZkVmVerifierTest is Test {
    bytes32 internal constant VKEY = keccak256("test.program.vkey");
    bytes32 internal constant DIGEST = keccak256("test.claim.digest");
    bytes internal constant PROOF = hex"4388a21c0102030405";

    SP1MockVerifier internal sp1Mock;
    ZkVmVerifier internal onMock;

    function setUp() public {
        sp1Mock = new SP1MockVerifier();
        onMock = new ZkVmVerifier(sp1Mock, VKEY);
    }

    function test_constructorRefusesZeroValues() public {
        vm.expectRevert(ZkVmVerifier.ZeroSp1Verifier.selector);
        new ZkVmVerifier(ISP1Verifier(address(0)), VKEY);
        vm.expectRevert(ZkVmVerifier.ZeroProgramVKey.selector);
        new ZkVmVerifier(sp1Mock, bytes32(0));
    }

    function test_immutablesAndRoute() public view {
        assertEq(address(onMock.SP1_VERIFIER()), address(sp1Mock));
        assertEq(onMock.PROGRAM_VKEY(), VKEY);
        assertEq(onMock.route(), bytes32("sp1-groth16"));
        assertEq(IInferenceVerifier(address(onMock)).route(), "sp1-groth16");
    }

    /// @dev The call ZkVmVerifier makes: its own key, public values abi.encode(claimDigest), the proof unchanged.
    function test_callsSp1VerifierWithKeyAndEncodedDigest() public {
        vm.expectCall(address(sp1Mock), abi.encodeCall(ISP1Verifier.verifyProof, (VKEY, abi.encode(DIGEST), bytes(""))));
        assertTrue(onMock.verify(DIGEST, ""));
    }

    /// @dev SP1MockVerifier accepts only an empty proof, and panics (assert) on any other. The panic is caught.
    function test_sp1MockAcceptsEmptyProofOnly() public view {
        assertTrue(onMock.verify(DIGEST, ""));
        assertFalse(onMock.verify(DIGEST, PROOF));
        assertFalse(onMock.verify(DIGEST, hex"00"));
    }

    function testFuzz_sp1MockRefusesAnyNonEmptyProof(bytes32 digest, bytes calldata proof) public view {
        vm.assume(proof.length > 0);
        assertFalse(onMock.verify(digest, proof));
    }

    /// @dev Against a verifier that accepts one triple: any change in digest, proof or program key gives false,
    /// not a revert.
    function test_strictVerifierBindsDigestProofAndKey() public {
        StrictSP1Verifier strict = new StrictSP1Verifier(VKEY, abi.encode(DIGEST), PROOF);
        ZkVmVerifier v = new ZkVmVerifier(strict, VKEY);
        assertTrue(v.verify(DIGEST, PROOF));
        assertFalse(v.verify(keccak256("another claim"), PROOF), "other digest");
        assertFalse(v.verify(DIGEST, hex"4388a21c0102030406"), "changed proof byte");
        assertFalse(v.verify(DIGEST, ""), "empty proof");
        ZkVmVerifier otherKey = new ZkVmVerifier(strict, keccak256("another program"));
        assertFalse(otherKey.verify(DIGEST, PROOF), "other program key");
    }

    function testFuzz_strictVerifierRefusesOtherDigests(bytes32 digest) public {
        vm.assume(digest != DIGEST);
        StrictSP1Verifier strict = new StrictSP1Verifier(VKEY, abi.encode(DIGEST), PROOF);
        ZkVmVerifier v = new ZkVmVerifier(strict, VKEY);
        assertFalse(v.verify(digest, PROOF));
    }

    function test_bareRevertAndOutOfGasGiveFalse() public {
        assertFalse(new ZkVmVerifier(new BareRevertSP1Verifier(), VKEY).verify(DIGEST, PROOF));
        ZkVmVerifier burner = new ZkVmVerifier(new GasBurnSP1Verifier(), VKEY);
        assertFalse(burner.verify{gas: 1_000_000}(DIGEST, PROOF));
    }

    /// @dev Documented exception: an SP1 verifier address with no code reverts in ZkVmVerifier itself
    /// (Solidity's code check runs before the call, outside try/catch). The gate's state is unchanged either way.
    function test_sp1VerifierWithoutCodeReverts() public {
        ZkVmVerifier v = new ZkVmVerifier(ISP1Verifier(makeAddr("no code")), VKEY);
        vm.expectRevert();
        v.verify(DIGEST, PROOF);
    }
}
