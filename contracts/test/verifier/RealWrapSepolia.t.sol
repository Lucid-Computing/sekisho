// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {console2} from "forge-std/Test.sol";
import {SepoliaScenariosTest} from "../integration/SepoliaScenarios.t.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {ZkVmVerifier} from "../../src/verifier/ZkVmVerifier.sol";
import {ISP1Verifier} from "sp1-contracts/ISP1Verifier.sol";

/// @notice M4's "done when": the real wrapped D1 and D2 proofs go through `submitVerdict` on the Sepolia domain
/// (chain id 11155111, the CREATE3 deployment of the public demo, the production program key, FlashProve's
/// published Maverick commitment ID and the M3 config hash), under 500k gas, and a wrapped proof is refused for
/// every mismatch of the binding checklist (SPEC § 9) tested here: verdict, withdrawal, gate, chain id, model,
/// configuration, program key, proof bytes, replay and GRACE. Not tested with the real proofs: the template or
/// codec, the config epoch and the policy (fixed at exact match); their controls use the test stubs (section 7).
/// @dev The proofs are not in git (AGENTS.md): put the release's `sepolia-D1.wrapped.json` and
/// `sepolia-D2.wrapped.json` in fixtures/wrapped/. They are `sekisho-wrap prove`'s `wrapped.json` with the local
/// `receipts_dir` replaced by the name of the receipts tar. Without them every test that needs them is skipped.
/// The test deploys the whole stack, SP1's v6.1.0 Groth16 verifier included, so it uses no contract already on
/// Sepolia. `--fork-url` on Sepolia gives the same result only while the CREATE3 addresses are still empty there.
contract RealWrapSepoliaTest is SepoliaScenariosTest {
    /// @dev FlashProve's published commitment ID for Maverick (docs/COMMITMENT.md).
    bytes32 internal constant MAVERICK_MODEL_ID = 0xc7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46;
    /// @dev configHash of policy.txt, KL.bin, layout.txt from the commitment (docs/COMMITMENT.md).
    bytes32 internal constant M3_CONFIG_HASH = 0x11892b6a01455f55b89df1d5bf327d7560faca10530fbbb393b6841332f24224;
    /// @dev `sekisho-wrap digest` on the Sepolia cases: D1 withdrawal 1 CLEAN, D2 withdrawal 5 SUSPICIOUS.
    bytes32 internal constant D1_CLAIM = 0x45db578ed8d80cabc82fc81519f9aa7edf6f785de6f1562db92ca994a350836e;
    bytes32 internal constant D2_CLAIM = 0x9962e4a643390ba7b2258b84cf5101f25a5fb064928625858738f368777308c9;
    uint256 internal constant D1_ID = 1;
    uint256 internal constant D2_ID = 5;
    uint256 internal constant GAS_TARGET = 500_000;
    uint256 internal constant CALL_GAS = 1_000_000;

    bytes32 internal modelId = MAVERICK_MODEL_ID;
    bytes32 internal configHash = M3_CONFIG_HASH;

    function _epochIds() internal view override returns (bytes32, bytes32) {
        return (modelId, configHash);
    }

    function _wrapped(string memory name) internal returns (bytes memory proof, bytes32 claim) {
        string memory path = string.concat("../fixtures/wrapped/sepolia-", name, ".wrapped.json");
        bool present;
        try vm.exists(path) returns (bool e) {
            present = e;
        } catch {}
        if (!present) vm.skip(true);
        string memory j = vm.readFile(path);
        proof = vm.parseJsonBytes(j, ".proof");
        claim = vm.parseJsonBytes32(j, ".claim_digest");
        assertEq(vm.parseJsonBytes32(j, ".program_vkey"), PRODUCTION_PROGRAM_VKEY, "made for the production key");
        assertEq(vm.parseJsonBytes(j, ".public_values"), abi.encode(claim), "public values = abi.encode(claim)");
    }

    function _gate() internal view returns (SekishoGate) {
        return SekishoGate(d.gate);
    }

    function _flip(bytes memory b, uint256 i) internal pure returns (bytes memory c) {
        c = bytes.concat(b);
        c[i] = c[i] ^ 0x01;
    }

    function _expectRejected(uint256 id, Verdict v, bytes memory proof) internal {
        bytes32 digest = _gate().claimDigestOf(id, v);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, id, digest));
        _gate().submitVerdict{gas: CALL_GAS}(id, v, proof);
    }

    function test_realDeploymentPinsTheProductionKeyAndModel() public {
        _wrapped("D1");
        _replay("D1");
        ConfigEpoch memory e0 = SekishoConfig(d.config).epoch(0);
        assertEq(block.chainid, SEPOLIA_CHAIN_ID);
        assertEq(e0.modelId, MAVERICK_MODEL_ID);
        assertEq(e0.configHash, M3_CONFIG_HASH);
        assertEq(e0.policy, 1, "exact match");
        assertEq(ZkVmVerifier(d.verifier).PROGRAM_VKEY(), PRODUCTION_PROGRAM_VKEY);
        assertEq(ZkVmVerifier(d.verifier).route(), bytes32("sp1-groth16"));
    }

    /// @dev D1: the real wrapped CLEAN proof releases the ordinary withdrawal on the fast path.
    function test_D1_realWrapReleases() public {
        (bytes memory proof, bytes32 claim) = _wrapped("D1");
        _replay("D1");
        string memory json = vm.readFile(_fixturePath("D1"));
        assertEq(vm.parseJsonUint(json, ".primary_withdrawal_id"), D1_ID);
        assertEq(claim, D1_CLAIM);
        assertEq(_gate().claimDigestOf(D1_ID, Verdict.Clean), D1_CLAIM, "the gate's claim is what the guest commits");
        address recipient = vm.parseJsonAddress(json, ".withdrawals[0].recipient");
        uint256 amount = vm.parseJsonUint(json, ".withdrawals[0].amount");
        uint256 had = MockToken(d.weth).balanceOf(recipient);

        vm.expectEmit(d.gate);
        emit SekishoGate.Verdict(D1_ID, Verdict.Clean, "sp1-groth16", D1_CLAIM);
        vm.prank(makeAddr("anyone"));
        uint256 before = gasleft();
        _gate().submitVerdict(D1_ID, Verdict.Clean, proof);
        uint256 used = before - gasleft();
        console2.log("submitVerdict gas (real wrap, Sepolia domain, D1 CLEAN, fast-path release):", used);
        assertLt(used, GAS_TARGET, "submitVerdict under 500k gas");
        assertEq(uint8(_gate().statusOf(D1_ID)), uint8(Status.Released));
        assertEq(MockToken(d.weth).balanceOf(recipient), had + amount);
    }

    /// @dev D2: the real wrapped SUSPICIOUS proof locks the last withdrawal of the drain.
    function test_D2_realWrapLocks() public {
        (bytes memory proof, bytes32 claim) = _wrapped("D2");
        _replay("D2");
        assertEq(vm.parseJsonUint(vm.readFile(_fixturePath("D2")), ".primary_withdrawal_id"), D2_ID);
        assertEq(claim, D2_CLAIM);
        assertEq(_gate().claimDigestOf(D2_ID, Verdict.Suspicious), D2_CLAIM);

        vm.prank(makeAddr("anyone"));
        uint256 before = gasleft();
        _gate().submitVerdict(D2_ID, Verdict.Suspicious, proof);
        uint256 used = before - gasleft();
        console2.log("submitVerdict gas (real wrap, Sepolia domain, D2 SUSPICIOUS, lock):", used);
        assertLt(used, GAS_TARGET, "submitVerdict under 500k gas");
        assertEq(uint8(_gate().statusOf(D2_ID)), uint8(Status.Locked));
    }

    /// @dev The verdict: each proof is refused for the other verdict.
    function test_refusesTheOtherVerdict() public {
        (bytes memory p1,) = _wrapped("D1");
        (bytes memory p2,) = _wrapped("D2");
        _replay("D1");
        _expectRejected(D1_ID, Verdict.Suspicious, p1);
        _replay("D2");
        _expectRejected(D2_ID, Verdict.Clean, p2);
    }

    /// @dev The withdrawal: D2's proof for another withdrawal of the same gate (id 4, same drain), and D1's proof on
    /// D2's gate (same id 1, another gate address in the domain separator).
    function test_refusesAnotherWithdrawalOrGate() public {
        (bytes memory p1,) = _wrapped("D1");
        (bytes memory p2,) = _wrapped("D2");
        _replay("D2");
        _expectRejected(D2_ID - 1, Verdict.Suspicious, p2);
        _expectRejected(1, Verdict.Clean, p1);
        _expectRejected(1, Verdict.Suspicious, p1);
    }

    /// @dev The model: the same deployment with another commitment ID.
    function test_refusesAnotherModel() public {
        (bytes memory proof,) = _wrapped("D1");
        modelId = keccak256("another model");
        _replay("D1");
        _expectRejected(D1_ID, Verdict.Clean, proof);
    }

    /// @dev The public configuration: the same deployment with another config hash.
    function test_refusesAnotherConfig() public {
        (bytes memory proof,) = _wrapped("D1");
        configHash = keccak256("another config");
        _replay("D1");
        _expectRejected(D1_ID, Verdict.Clean, proof);
    }

    /// @dev The verifier: the deployed SP1 verifier with another program key (the TEST build's) refuses the proof.
    /// Deploy.s.sol refuses that key outside Anvil, so the control builds the adapter directly.
    function test_refusesAnotherProgramKey() public {
        (bytes memory proof,) = _wrapped("D1");
        _replay("D1");
        ISP1Verifier sp1 = ISP1Verifier(d.sp1Verifier);
        assertTrue(new ZkVmVerifier(sp1, PRODUCTION_PROGRAM_VKEY).verify(D1_CLAIM, proof), "production key");
        assertFalse(new ZkVmVerifier(sp1, TEST_AGG_PROGRAM_VKEY).verify(D1_CLAIM, proof), "TEST build key");
        assertFalse(new ZkVmVerifier(sp1, TINY_TEST_PROGRAM_VKEY).verify(D1_CLAIM, proof), "tiny test guest key");
    }

    /// @dev The proof: one flipped byte in the selector, a proof word and the last byte.
    function test_refusesFlippedProofBytes() public {
        (bytes memory proof,) = _wrapped("D1");
        _replay("D1");
        uint256[3] memory at = [uint256(0), 4 + 32 * 3 + 31, proof.length - 1];
        for (uint256 i; i < at.length; ++i) {
            _expectRejected(D1_ID, Verdict.Clean, _flip(proof, at[i]));
        }
        assertEq(uint8(_gate().statusOf(D1_ID)), uint8(Status.Pending));
        _gate().submitVerdict(D1_ID, Verdict.Clean, proof);
        assertEq(uint8(_gate().statusOf(D1_ID)), uint8(Status.Released));
    }

    /// @dev One verdict only: the accepted proof again.
    function test_refusesReplay() public {
        (bytes memory proof,) = _wrapped("D2");
        _replay("D2");
        _gate().submitVerdict(D2_ID, Verdict.Suspicious, proof);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, D2_ID, Status.Locked));
        _gate().submitVerdict(D2_ID, Verdict.Suspicious, proof);
    }

    /// @dev The chain id: the same deployment and proof seen from another chain. The request's domain separator
    /// reads block.chainid, so the claim changes.
    function test_refusesAnotherChainId() public {
        (bytes memory proof,) = _wrapped("D1");
        _replay("D1");
        vm.chainId(1);
        assertTrue(_gate().claimDigestOf(D1_ID, Verdict.Clean) != D1_CLAIM, "chain id is bound");
        _expectRejected(D1_ID, Verdict.Clean, proof);
    }

    /// @dev Timing: the valid proof after GRACE.
    function test_refusesAfterGrace() public {
        (bytes memory proof,) = _wrapped("D1");
        _replay("D1");
        vm.warp(block.timestamp + 1 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.GraceExpired.selector, D1_ID));
        _gate().submitVerdict(D1_ID, Verdict.Clean, proof);
    }
}
