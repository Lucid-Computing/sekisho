// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Fixture} from "../utils/Fixture.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {Features, Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {StubCodec} from "../utils/StubCodec.sol";

/// @notice Negative controls for every binding in SPEC § 9 and the Bindings row of SPEC § 7.
/// @dev A "valid proof" is MockVerifier in AcceptExpected mode: it accepts exactly one claim digest. Each test
/// builds the digest a proof would bind if one input differed, shows the gate refuses it with state unchanged,
/// then shows the honest digest is accepted (positive control), so the refusal comes from the binding alone.
/// With StubCodec, "one field digit" is a feature value off by one and "one template token" is a template
/// hash off by one bit. test/integration/RealCodec.t.sol runs every control here again with the real
/// PromptCodec, and adds token-level controls (one field digit, one template token, verdict, domain separator).
contract BindingsTest is Fixture {
    uint256 internal id;
    Features internal f;

    function setUp() public override {
        super.setUp();
        _deposit(weth, 1000 ether);
        id = _queue(weth, 10 ether, alice);
        f = gate.featuresOf(id);
    }

    // ------------------------------------------------------------ helpers

    function _rh(IPromptCodec c, uint256 chainId, address g, uint256 wid, Features memory feat, Verdict v)
        internal
        view
        returns (bytes32)
    {
        return c.requestHash(chainId, g, wid, feat, v);
    }

    function _honestRh(Verdict v) internal view returns (bytes32) {
        return _rh(codec, block.chainid, address(gate), id, f, v);
    }

    /// @dev A proof of `proven` is refused for (wid, v); nothing changes.
    function _refused(SekishoGate g, MockVerifier ver, uint256 wid, Verdict v, bytes32 proven) internal {
        bytes32 expectedDigest = g.claimDigestOf(wid, v);
        assertNotEq(proven, expectedDigest, "control is vacuous: digests are equal");
        ver.setExpected(proven);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, wid, expectedDigest));
        g.submitVerdict(wid, v, "");
        SekishoGate.Withdrawal memory w = g.getWithdrawal(wid);
        assertEq(uint8(w.status), uint8(Status.Pending));
        assertEq(uint8(w.verdict), uint8(Verdict.None));
    }

    function _refused(Verdict v, bytes32 proven) internal {
        _refused(gate, verifier, id, v, proven);
    }

    /// @dev Positive control: a proof of the honest digest is accepted.
    function _accepted(SekishoGate g, MockVerifier ver, uint256 wid, Verdict v, bytes32 proven) internal {
        ver.setExpected(proven);
        g.submitVerdict(wid, v, "");
        assertEq(uint8(g.getWithdrawal(wid).verdict), uint8(v));
    }

    function _acceptedHonest(Verdict v) internal {
        _accepted(gate, verifier, id, v, _digest(MODEL_ID, CONFIG_HASH, _honestRh(v), POLICY));
    }

    // ------------------------------------------------------------ the model and its configuration

    function test_binding_modelId() public {
        _refused(Verdict.Clean, _digest(keccak256("another model"), CONFIG_HASH, _honestRh(Verdict.Clean), POLICY));
        _acceptedHonest(Verdict.Clean);
    }

    function test_binding_configHash() public {
        _refused(Verdict.Clean, _digest(MODEL_ID, keccak256("other KL.bin"), _honestRh(Verdict.Clean), POLICY));
        _acceptedHonest(Verdict.Clean);
    }

    function test_binding_policy() public {
        _refused(Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, _honestRh(Verdict.Clean), 2)); // clipped gap
        _refused(Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, _honestRh(Verdict.Clean), 0));
        _acceptedHonest(Verdict.Clean);
        // And no epoch can carry another policy.
        ConfigEpoch memory e = _epoch(codec, verifier);
        e.policy = 2;
        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.BadPolicy.selector, uint8(2)));
        config.proposeConfig(e);
    }

    // ------------------------------------------------------------ config epoch

    /// @dev A config change after queue changes neither the claim nor the verifier of the queued withdrawal.
    function test_binding_configEpochPostQueueChange() public {
        bytes32 before = gate.claimDigestOf(id, Verdict.Clean);
        MockVerifier v1 = new MockVerifier();
        StubCodec c1 = new StubCodec(keccak256("template v2"));
        ConfigEpoch memory e1 = _epoch(c1, v1);
        e1.modelId = keccak256("model v2");
        e1.configHash = keccak256("config v2");
        vm.prank(council);
        config.proposeConfig(e1);
        // Keep the withdrawal inside GRACE: use a fresh one queued just before the change applies.
        vm.warp(block.timestamp + CONFIG_DELAY - 10 minutes);
        uint256 wid = _queue(weth, 10 ether, bob);
        Features memory wf = gate.featuresOf(wid);
        bytes32 honest = gate.claimDigestOf(wid, Verdict.Clean);
        vm.warp(block.timestamp + 10 minutes);
        config.applyConfig();
        assertEq(config.currentEpoch(), 1);

        assertEq(gate.claimDigestOf(id, Verdict.Clean), before, "old claim unchanged");
        assertEq(gate.claimDigestOf(wid, Verdict.Clean), honest, "claim unchanged");
        assertEq(gate.getWithdrawal(wid).configEpoch, 0);

        // A proof made under the new epoch (new model, config and codec) is refused, even though the new
        // epoch's verifier would accept anything.
        bytes32 newEpochDigest =
            _digest(e1.modelId, e1.configHash, _rh(c1, block.chainid, address(gate), wid, wf, Verdict.Clean), POLICY);
        v1.setMode(MockVerifier.Mode.AcceptAll);
        _refused(gate, verifier, wid, Verdict.Clean, newEpochDigest);
        // The epoch-0 proof, checked by the epoch-0 verifier, is accepted.
        _accepted(gate, verifier, wid, Verdict.Clean, honest);
    }

    // ------------------------------------------------------------ the prompt and template

    function test_binding_templateCodec() public {
        StubCodec other = new StubCodec(keccak256("another template"));
        bytes32 rh = _rh(other, block.chainid, address(gate), id, f, Verdict.Clean);
        _refused(Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, rh, POLICY));
        _acceptedHonest(Verdict.Clean);
    }

    function test_binding_oneTemplateToken() public {
        bytes32 th = codec.templateHash();
        StubCodec oneOff = new StubCodec(th ^ bytes32(uint256(1)));
        bytes32 rh = _rh(oneOff, block.chainid, address(gate), id, f, Verdict.Clean);
        _refused(Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, rh, POLICY));
        // An epoch cannot pin a template hash its codec does not report.
        ConfigEpoch memory e = _epoch(codec, verifier);
        e.templateHash = th ^ bytes32(uint256(1));
        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.TemplateMismatch.selector, e.templateHash, th));
        config.proposeConfig(e);
        _acceptedHonest(Verdict.Clean);
    }

    function test_binding_oneFieldDigit() public {
        for (uint256 field; field < 6; ++field) {
            Features memory t =
                Features(f.tokenIndex, f.amountBps, f.outflow1hBps, f.outflow24hBps, f.count1h, f.newRecipient);
            if (field == 0) t.tokenIndex += 1;
            if (field == 1) t.amountBps += 1;
            if (field == 2) t.outflow1hBps += 1;
            if (field == 3) t.outflow24hBps += 1;
            if (field == 4) t.count1h += 1;
            if (field == 5) t.newRecipient = !t.newRecipient;
            bytes32 rh = _rh(codec, block.chainid, address(gate), id, t, Verdict.Clean);
            _refused(Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, rh, POLICY));
        }
        _acceptedHonest(Verdict.Clean);
    }

    // ------------------------------------------------------------ the withdrawal

    /// @dev Two withdrawals with identical features: only the id differs, and the proof does not transfer.
    function test_binding_withdrawalId() public {
        vm.warp(block.timestamp + 25 hours); // id's outflow has left the window
        uint256 other = _queue(weth, 10 ether, bob); // new recipient, same amount, same balance
        Features memory otherF = gate.featuresOf(other);
        assertEq(keccak256(abi.encode(otherF)), keccak256(abi.encode(f)), "features must be identical");
        bytes32 rh = _rh(codec, block.chainid, address(gate), id, otherF, Verdict.Clean); // id, not other
        _refused(gate, verifier, other, Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, rh, POLICY));
        _accepted(gate, verifier, other, Verdict.Clean, gate.claimDigestOf(other, Verdict.Clean));
    }

    function test_binding_chainId() public {
        bytes32 proven = gate.claimDigestOf(id, Verdict.Clean); // proof made for chain 31337
        vm.chainId(11155111);
        _refused(Verdict.Clean, proven);
        vm.chainId(31337);
        _accepted(gate, verifier, id, Verdict.Clean, proven);
    }

    /// @dev A second deployment with the same config and an identical withdrawal: the proof does not transfer.
    function test_binding_gateAddress() public {
        Stack memory s2 = deployStack(_epoch(codec, verifier));
        _deposit(s2.bridge, weth, 1000 ether);
        uint256 id2 = _queue(s2.bridge, weth, 10 ether, alice);
        assertEq(id2, id);
        assertEq(keccak256(abi.encode(s2.gate.featuresOf(id2))), keccak256(abi.encode(f)));
        bytes32 provenForGate1 = gate.claimDigestOf(id, Verdict.Clean);
        _refused(s2.gate, verifier, id2, Verdict.Clean, provenForGate1);
        _accepted(s2.gate, verifier, id2, Verdict.Clean, s2.gate.claimDigestOf(id2, Verdict.Clean));
    }

    // ------------------------------------------------------------ the verdict

    function test_binding_verdictToken() public {
        _refused(Verdict.Clean, gate.claimDigestOf(id, Verdict.Suspicious));
        _refused(Verdict.Suspicious, gate.claimDigestOf(id, Verdict.Clean));
        _acceptedHonest(Verdict.Suspicious);
    }

    // ------------------------------------------------------------ the verifier

    /// @dev Only the verifier of the withdrawal's own epoch is asked. A newer epoch that changes nothing but the
    /// verifier, to one that accepts everything, does not open a withdrawal queued before the change.
    function test_binding_verifier() public {
        MockVerifier rogue = new MockVerifier();
        rogue.setMode(MockVerifier.Mode.AcceptAll);
        ConfigEpoch memory e1 = _epoch(codec, rogue); // same model, config, policy and codec
        vm.prank(council);
        config.proposeConfig(e1);
        // Queue just before the change applies, so the withdrawal is still inside GRACE afterwards.
        vm.warp(block.timestamp + CONFIG_DELAY - 10 minutes);
        uint256 wid = _queue(weth, 10 ether, bob);
        vm.warp(block.timestamp + 10 minutes);
        config.applyConfig();
        assertEq(address(config.epoch(config.currentEpoch()).verifier), address(rogue));
        assertEq(gate.getWithdrawal(wid).configEpoch, 0);

        // The epoch-0 verifier refuses (RejectAll), so the proof is refused although the current verifier
        // would accept it.
        verifier.setMode(MockVerifier.Mode.RejectAll);
        bytes32 d = gate.claimDigestOf(wid, Verdict.Clean);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, wid, d));
        gate.submitVerdict(wid, Verdict.Clean, "garbage");
        assertEq(uint8(gate.statusOf(wid)), uint8(Status.Pending));

        // The rogue is really wired in: a withdrawal queued under epoch 1 is accepted with a garbage proof.
        uint256 later = _queue(weth, 10 ether, alice);
        assertEq(gate.getWithdrawal(later).configEpoch, 1);
        vm.expectEmit(address(gate));
        emit SekishoGate.Verdict(later, Verdict.Clean, rogue.route(), gate.claimDigestOf(later, Verdict.Clean));
        gate.submitVerdict(later, Verdict.Clean, "garbage");

        // Positive control: the epoch-0 verifier accepts the honest proof for the old withdrawal.
        verifier.setExpected(d);
        vm.expectEmit(address(gate));
        emit SekishoGate.Verdict(wid, Verdict.Clean, verifier.route(), d);
        gate.submitVerdict(wid, Verdict.Clean, "");
    }

    // ------------------------------------------------------------ one verdict only, and timing

    function test_binding_replayOnSecondWithdrawal() public {
        uint256 second = _queue(weth, 10 ether, alice);
        bytes32 proofForFirst = gate.claimDigestOf(id, Verdict.Clean);
        _accepted(gate, verifier, id, Verdict.Clean, proofForFirst);
        // Same proof, second withdrawal: refused.
        _refused(gate, verifier, second, Verdict.Clean, proofForFirst);
        // Same proof, first withdrawal again: refused (one verdict only).
        verifier.setExpected(proofForFirst);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Released));
        gate.submitVerdict(id, Verdict.Clean, "");
    }

    function test_binding_verdictAfterGrace() public {
        bytes32 honest = gate.claimDigestOf(id, Verdict.Clean);
        verifier.setExpected(honest);
        vm.warp(block.timestamp + GRACE + 1);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.GraceExpired.selector, id));
        gate.submitVerdict(id, Verdict.Clean, "");
        assertEq(uint8(gate.statusOf(id)), uint8(Status.Pending));
    }

    function test_binding_verdictOnLocked() public {
        // Locked by timeout.
        vm.warp(block.timestamp + GRACE + 1);
        gate.escalate(id);
        verifier.setExpected(gate.claimDigestOf(id, Verdict.Clean));
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Locked));
        gate.submitVerdict(id, Verdict.Clean, "");

        // Locked by a SUSPICIOUS verdict: a later CLEAN proof is refused.
        uint256 second = _queue(weth, 10 ether, bob);
        _accepted(gate, verifier, second, Verdict.Suspicious, gate.claimDigestOf(second, Verdict.Suspicious));
        verifier.setExpected(gate.claimDigestOf(second, Verdict.Clean));
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, second, Status.Locked));
        gate.submitVerdict(second, Verdict.Clean, "");
        assertEq(uint8(gate.getWithdrawal(second).verdict), uint8(Verdict.Suspicious));
    }
}
