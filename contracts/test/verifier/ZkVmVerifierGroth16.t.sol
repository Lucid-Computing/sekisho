// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig} from "../../src/gate/SekishoConfig.sol";
import {Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {ZkVmVerifier} from "../../src/verifier/ZkVmVerifier.sol";
import {SP1Verifier as SP1VerifierGroth16} from "sp1-contracts/v6.1.0/SP1VerifierGroth16.sol";
import {Groth16D1Fixture as F} from "./Groth16D1Fixture.sol";

/// @notice The real SP1 Groth16 verifier (circuit v6.1.0) and a real Groth16 proof, through ZkVmVerifier and the
/// gate, on the stack exactly as scripts/devnet.sh deploys it with VERIFIER=zkvm.
/// @dev The proof is of a tiny test guest that commits abi.encode(digest) and checks nothing else
/// (sekisho-deps/sp1-tiny, fixtures/groth16-d1.json). It is NOT a FlashProve proof: it shows the on-chain half of
/// the route (SP1 verifier, ZkVmVerifier, gate) with a real proof, not that any model said CLEAN. Its digest is the
/// gate's claim digest for scenario D1's withdrawal 1 with verdict CLEAN, on the devnet deployment with Anvil's
/// placeholder model ID and config hash and the frozen template 0xd258a22f... (frozen 2026-12-04, same hash as the
/// draft the proof was made with). When D1's request hash changes (a
/// template change regenerates fixtures/scenarios), `test_fixtureDigestIsD1CleanClaim` fails: prove the new digest
/// with sekisho-deps/sp1-tiny and regenerate Groth16D1Fixture.sol.
contract ZkVmVerifierGroth16Test is Test, Deploy {
    // Anvil's public default accounts (test keys, Anvil only), as in scripts/devnet.sh.
    address internal constant DEVNET_DEPLOYER = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266; // account 0
    address internal constant DEVNET_COUNCIL = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; // account 1
    address internal constant DEVNET_OPERATOR = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC; // account 2
    address internal constant DEVNET_DEPOSITOR = 0x90F79bf6EB2c4f870365E785982E1f101E93b906; // account 3
    address internal constant DEVNET_GATE = 0x0165878A594ca255338adfa4d48449f69242Eb8F;
    uint256 internal constant D1_ID = 1;
    uint256 internal constant GAS_TARGET = 500_000;
    /// @dev Gas for one call in the negative controls: twice the target, like a transaction's gas limit.
    uint256 internal constant CALL_GAS = 1_000_000;

    Deployment internal d;
    SekishoGate internal gate;
    string internal d1;

    function setUp() public {
        d1 = vm.readFile("../fixtures/scenarios/D1.json");
    }

    /// @dev Deploy.deploy with VERIFIER=zkvm and no SP1_VERIFIER, sent by Anvil account 0 from nonce 0, then
    /// Seed.s.sol's deposits, then D1's withdrawal at D1's timestamp.
    function _devnetWithD1(bytes32 programVKey) internal {
        assertEq(block.chainid, ANVIL_CHAIN_ID);
        Params memory p = Params({
            deployer: DEVNET_DEPLOYER,
            council: DEVNET_COUNCIL,
            operator: DEVNET_OPERATOR,
            codec: address(0),
            verifier: address(0),
            modelId: bytes32(0),
            configHash: bytes32(0),
            lock: 7 days,
            grace: 1 hours,
            configDelay: 7 days,
            fastCapBps: 500
        });
        ZkVmParams memory z = ZkVmParams({enabled: true, sp1Verifier: address(0), programVKey: programVKey});
        vm.startBroadcast(DEVNET_DEPLOYER);
        d = deploy(p, z);
        vm.stopBroadcast();
        gate = SekishoGate(d.gate);
        assertEq(d.gate, DEVNET_GATE, "the zkvm path keeps the devnet gate address");

        _seed(MockToken(d.weth), vm.parseJsonUint(d1, ".deposits[0].amount"));
        _seed(MockToken(d.usdc), vm.parseJsonUint(d1, ".deposits[1].amount"));
        _queueD1();
    }

    function _seed(MockToken token, uint256 amount) internal {
        vm.startPrank(DEVNET_DEPOSITOR);
        token.mint(DEVNET_DEPOSITOR, amount);
        token.approve(d.bridge, amount);
        MockRollupBridge(d.bridge).deposit(address(token), amount, DEVNET_DEPOSITOR);
        vm.stopPrank();
    }

    function _queueD1() internal returns (uint256 id) {
        assertEq(vm.parseJsonString(d1, ".withdrawals[0].token"), "WETH");
        vm.warp(vm.parseJsonUint(d1, ".withdrawals[0].timestamp"));
        vm.prank(DEVNET_OPERATOR);
        id = MockRollupBridge(d.bridge)
            .finaliseWithdrawal(
                d.weth,
                vm.parseJsonUint(d1, ".withdrawals[0].amount"),
                vm.parseJsonAddress(d1, ".withdrawals[0].recipient"),
                vm.parseJsonBytes32(d1, ".withdrawals[0].l2_tx_hash")
            );
    }

    function _flip(bytes memory b, uint256 i) internal pure returns (bytes memory c) {
        c = bytes.concat(b);
        c[i] = c[i] ^ 0x01;
    }

    // ---------------------------------------------------------------- the proof and the verifiers

    function test_proofShape() public pure {
        bytes memory proof = F.proof();
        assertEq(proof.length, F.PROOF_LENGTH);
        assertEq(proof.length, 4 + 32 * 11, "selector, exit code, vk root, nonce, 8 words");
        assertEq(bytes4(proof), F.SELECTOR);
    }

    function test_sp1VerifierAcceptsTheRealProof() public {
        SP1VerifierGroth16 sp1 = new SP1VerifierGroth16();
        assertEq(sp1.VERSION(), "v6.1.0");
        assertEq(bytes4(sp1.VERIFIER_HASH()), F.SELECTOR, "proof made for this circuit");
        sp1.verifyProof(F.VKEY, abi.encode(F.DIGEST), F.proof());

        ZkVmVerifier v = new ZkVmVerifier(sp1, F.VKEY);
        assertTrue(v.verify(F.DIGEST, F.proof()));
        assertFalse(v.verify(keccak256("another claim"), F.proof()), "other digest");
        assertFalse(v.verify(F.DIGEST, ""), "empty proof");
        assertFalse(new ZkVmVerifier(sp1, keccak256("another program")).verify(F.DIGEST, F.proof()), "other key");
    }

    /// @dev Every 32-byte word of the proof, and the selector, matters: one flipped bit in any of them is refused.
    /// A point that is not on the curve makes the BN254 precompile fail, and a failing precompile uses all the gas
    /// it was given, so each call gets a realistic budget (`CALL_GAS`) instead of the test's whole gas.
    function test_flippedProofBytesAreRefused() public {
        ZkVmVerifier v = new ZkVmVerifier(new SP1VerifierGroth16(), F.VKEY);
        bytes memory proof = F.proof();
        assertTrue(v.verify{gas: CALL_GAS}(F.DIGEST, proof), "genuine proof within the budget");
        // Byte 0 (selector), then two bytes of each word: exit code, vk root, nonce, the 8 proof words.
        assertFalse(v.verify{gas: CALL_GAS}(F.DIGEST, _flip(proof, 0)), "selector");
        for (uint256 w; w < 11; ++w) {
            assertFalse(v.verify{gas: CALL_GAS}(F.DIGEST, _flip(proof, 4 + 32 * w + 31)), "word low byte");
            assertFalse(v.verify{gas: CALL_GAS}(F.DIGEST, _flip(proof, 4 + 32 * w + 16)), "word middle byte");
        }
    }

    // ---------------------------------------------------------------- through the gate, devnet deployment

    function test_deployPathWiresTheRealVerifier() public {
        _devnetWithD1(F.VKEY);
        ZkVmVerifier v = ZkVmVerifier(d.verifier);
        assertEq(address(SekishoConfig(d.config).epoch(0).verifier), d.verifier);
        assertEq(address(v.SP1_VERIFIER()), d.sp1Verifier);
        assertEq(v.PROGRAM_VKEY(), F.VKEY);
        assertEq(v.route(), bytes32("sp1-groth16"));
        assertEq(SP1VerifierGroth16(d.sp1Verifier).VERSION(), "v6.1.0");
        assertEq(d.sp1Verifier.codehash, address(new SP1VerifierGroth16()).codehash);
    }

    /// @dev The proof's committed digest is the gate's claim digest for D1 withdrawal 1, CLEAN.
    function test_fixtureDigestIsD1CleanClaim() public {
        _devnetWithD1(F.VKEY);
        assertEq(
            gate.requestHashOf(D1_ID, Verdict.Clean),
            vm.parseJsonBytes32(d1, ".withdrawals[0].request_hash.CLEAN"),
            "D1 request hash"
        );
        assertEq(
            gate.claimDigestOf(D1_ID, Verdict.Clean),
            F.DIGEST,
            "D1's claim digest changed: prove it again with sekisho-deps/sp1-tiny and regenerate Groth16D1Fixture.sol"
        );
    }

    function test_submitVerdictAcceptsRealProof() public {
        _devnetWithD1(F.VKEY);
        address recipient = vm.parseJsonAddress(d1, ".withdrawals[0].recipient");
        uint256 amount = vm.parseJsonUint(d1, ".withdrawals[0].amount");
        bytes memory proof = F.proof();

        vm.expectEmit(address(gate));
        emit SekishoGate.Verdict(D1_ID, Verdict.Clean, "sp1-groth16", F.DIGEST);
        vm.prank(makeAddr("anyone"));
        uint256 before = gasleft();
        gate.submitVerdict(D1_ID, Verdict.Clean, proof);
        uint256 used = before - gasleft();
        console2.log("submitVerdict gas (real SP1 Groth16 v6.1.0, D1 CLEAN, fast-path release):", used);
        assertLt(used, GAS_TARGET, "submitVerdict under 500k gas");

        assertEq(uint8(gate.statusOf(D1_ID)), uint8(Status.Released));
        assertEq(MockToken(d.weth).balanceOf(recipient), amount);
    }

    /// @dev Negative control: the same proof through a ZkVmVerifier with another program key.
    function test_refusesWrongProgramKey() public {
        _devnetWithD1(keccak256("another program"));
        assertEq(gate.claimDigestOf(D1_ID, Verdict.Clean), F.DIGEST, "same claim, only the key differs");
        bytes memory proof = F.proof();
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, D1_ID, F.DIGEST));
        gate.submitVerdict(D1_ID, Verdict.Clean, proof);
        assertEq(uint8(gate.statusOf(D1_ID)), uint8(Status.Pending));
    }

    /// @dev Negative control: one flipped proof byte, in the selector and in proof words. With a 1M gas budget the
    /// gate still ends in `ProofRejected`, even when a failing precompile has used most of the gas.
    function test_refusesFlippedProofByte() public {
        _devnetWithD1(F.VKEY);
        bytes memory proof = F.proof();
        uint256[3] memory at = [uint256(0), 4 + 32 * 3 + 31, proof.length - 1];
        for (uint256 i; i < at.length; ++i) {
            bytes memory bad = _flip(proof, at[i]);
            vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, D1_ID, F.DIGEST));
            gate.submitVerdict{gas: CALL_GAS}(D1_ID, Verdict.Clean, bad);
        }
        assertEq(uint8(gate.statusOf(D1_ID)), uint8(Status.Pending));
        // The genuine proof still goes through afterwards.
        gate.submitVerdict(D1_ID, Verdict.Clean, proof);
        assertEq(uint8(gate.statusOf(D1_ID)), uint8(Status.Released));
    }

    /// @dev Negative control: a different digest. The same proof on another withdrawal (same token, amount and
    /// recipient, so only the withdrawal id differs), and on the other verdict.
    function test_refusesOtherWithdrawalAndOtherVerdict() public {
        _devnetWithD1(F.VKEY);
        uint256 other = _queueD1();
        assertEq(other, D1_ID + 1);
        bytes32 otherDigest = gate.claimDigestOf(other, Verdict.Clean);
        assertTrue(otherDigest != F.DIGEST);
        bytes memory proof = F.proof();
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, other, otherDigest));
        gate.submitVerdict(other, Verdict.Clean, proof);

        bytes32 suspicious = gate.claimDigestOf(D1_ID, Verdict.Suspicious);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, D1_ID, suspicious));
        gate.submitVerdict(D1_ID, Verdict.Suspicious, proof);
    }

    /// @dev Negative control: replay. After the verdict is accepted the same proof is refused for the same
    /// withdrawal (one verdict only).
    function test_refusesReplay() public {
        _devnetWithD1(F.VKEY);
        bytes memory proof = F.proof();
        gate.submitVerdict(D1_ID, Verdict.Clean, proof);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, D1_ID, Status.Released));
        gate.submitVerdict(D1_ID, Verdict.Clean, proof);
    }

    /// @dev Negative control: the valid proof after GRACE.
    function test_refusesAfterGrace() public {
        _devnetWithD1(F.VKEY);
        vm.warp(block.timestamp + 1 hours + 1);
        bytes memory proof = F.proof();
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.GraceExpired.selector, D1_ID));
        gate.submitVerdict(D1_ID, Verdict.Clean, proof);
    }
}
