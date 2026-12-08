// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Fixture} from "../utils/Fixture.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {IInferenceVerifier} from "../../src/verifier/IInferenceVerifier.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {StubCodec} from "../utils/StubCodec.sol";
import {MutableCodec} from "../utils/MutableCodec.sol";

contract SekishoConfigTest is Fixture {
    function _next() internal returns (ConfigEpoch memory e) {
        e = _epoch(new StubCodec(keccak256("t2")), new MockVerifier());
        e.modelId = keccak256("model2");
    }

    function _eq(ConfigEpoch memory a, ConfigEpoch memory b) internal pure {
        assertEq(a.modelId, b.modelId);
        assertEq(a.configHash, b.configHash);
        assertEq(a.policy, b.policy);
        assertEq(address(a.codec), address(b.codec));
        assertEq(a.templateHash, b.templateHash);
        assertEq(address(a.verifier), address(b.verifier));
    }

    function test_initialEpoch() public view {
        assertEq(config.currentEpoch(), 0);
        assertEq(config.council(), council);
        assertEq(config.CONFIG_DELAY(), CONFIG_DELAY);
        _eq(config.epoch(0), _epoch(codec, verifier));
        (, uint64 at) = config.pendingConfig();
        assertEq(at, 0);
    }

    function test_unknownEpoch() public {
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.UnknownEpoch.selector, uint64(1)));
        config.epoch(1);
    }

    function test_constructorChecks() public {
        ConfigEpoch memory e = _epoch(codec, verifier);
        vm.expectRevert(SekishoConfig.ZeroAddress.selector);
        new SekishoConfig(address(0), CONFIG_DELAY, e);
        vm.expectRevert(SekishoConfig.ZeroParameter.selector);
        new SekishoConfig(council, 0, e);
        _expectInvalid(e);
    }

    /// @dev Every invalid epoch is refused by the constructor and by proposeConfig.
    function _expectInvalid(ConfigEpoch memory good) internal {
        ConfigEpoch memory e = _copy(good);
        e.policy = 2; // clipped gap is refused
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.BadPolicy.selector, uint8(2)));
        new SekishoConfig(council, CONFIG_DELAY, e);
        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.BadPolicy.selector, uint8(2)));
        config.proposeConfig(e);

        e = _copy(good);
        e.policy = 0;
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.BadPolicy.selector, uint8(0)));
        new SekishoConfig(council, CONFIG_DELAY, e);

        e = _copy(good);
        e.modelId = 0;
        _expectBad(e);
        e = _copy(good);
        e.configHash = 0;
        _expectBad(e);
        e = _copy(good);
        e.codec = IPromptCodec(address(0xC0DEC));
        _expectBad(e);
        e = _copy(good);
        e.verifier = IInferenceVerifier(address(0));
        _expectBad(e);

        e = _copy(good);
        e.templateHash = keccak256("other");
        vm.expectRevert(
            abi.encodeWithSelector(SekishoConfig.TemplateMismatch.selector, e.templateHash, good.templateHash)
        );
        new SekishoConfig(council, CONFIG_DELAY, e);
        vm.prank(council);
        vm.expectRevert(
            abi.encodeWithSelector(SekishoConfig.TemplateMismatch.selector, e.templateHash, good.templateHash)
        );
        config.proposeConfig(e);
    }

    function _expectBad(ConfigEpoch memory e) internal {
        vm.expectRevert(SekishoConfig.BadEpoch.selector);
        new SekishoConfig(council, CONFIG_DELAY, e);
        vm.prank(council);
        vm.expectRevert(SekishoConfig.BadEpoch.selector);
        config.proposeConfig(e);
    }

    function _copy(ConfigEpoch memory a) internal pure returns (ConfigEpoch memory b) {
        b = ConfigEpoch(a.modelId, a.configHash, a.policy, a.codec, a.templateHash, a.verifier);
    }

    function test_proposeOnlyCouncil() public {
        ConfigEpoch memory e = _next();
        vm.expectRevert(SekishoConfig.NotCouncil.selector);
        config.proposeConfig(e);
    }

    function test_proposeAndApply() public {
        ConfigEpoch memory e = _next();
        uint64 at = uint64(block.timestamp) + CONFIG_DELAY;
        vm.expectEmit(address(config));
        emit SekishoConfig.ConfigProposed(1, at, e);
        vm.prank(council);
        config.proposeConfig(e);
        (ConfigEpoch memory p, uint64 pAt) = config.pendingConfig();
        _eq(p, e);
        assertEq(pAt, at);

        vm.warp(at - 1);
        vm.expectRevert(abi.encodeWithSelector(SekishoConfig.TooEarly.selector, at));
        config.applyConfig();

        vm.warp(at);
        vm.expectEmit(address(config));
        emit SekishoConfig.ConfigApplied(1, e);
        vm.prank(makeAddr("anyone"));
        config.applyConfig();
        assertEq(config.currentEpoch(), 1);
        _eq(config.epoch(1), e);
        _eq(config.epoch(0), _epoch(codec, verifier)); // old epoch still readable, unchanged
        (, pAt) = config.pendingConfig();
        assertEq(pAt, 0);
    }

    function test_onePendingAtATime() public {
        ConfigEpoch memory e = _next();
        vm.startPrank(council);
        config.proposeConfig(e);
        vm.expectRevert(SekishoConfig.ProposalPending.selector);
        config.proposeConfig(e);
        vm.stopPrank();
    }

    function test_cancelProposal() public {
        vm.expectRevert(SekishoConfig.NotCouncil.selector);
        config.cancelProposal();
        vm.prank(council);
        vm.expectRevert(SekishoConfig.NoProposal.selector);
        config.cancelProposal();

        ConfigEpoch memory e = _next();
        vm.prank(council);
        config.proposeConfig(e);
        vm.expectEmit(address(config));
        emit SekishoConfig.ConfigCancelled(1);
        vm.prank(council);
        config.cancelProposal();
        vm.warp(block.timestamp + CONFIG_DELAY);
        vm.expectRevert(SekishoConfig.NoProposal.selector);
        config.applyConfig();
        assertEq(config.currentEpoch(), 0);
        // A new proposal is allowed after a cancel.
        vm.prank(council);
        config.proposeConfig(e);
    }

    function test_applyWithoutProposal() public {
        vm.expectRevert(SekishoConfig.NoProposal.selector);
        config.applyConfig();
    }

    /// @dev templateHash must equal codec.templateHash() at apply time too.
    function test_applyRechecksTemplate() public {
        MutableCodec m = new MutableCodec(keccak256("m"));
        ConfigEpoch memory e = _epoch(m, verifier);
        vm.prank(council);
        config.proposeConfig(e);
        m.setReported(keccak256("changed"));
        vm.warp(block.timestamp + CONFIG_DELAY);
        vm.expectRevert(
            abi.encodeWithSelector(SekishoConfig.TemplateMismatch.selector, keccak256("m"), keccak256("changed"))
        );
        config.applyConfig();
    }

    function test_epochsAppendOnly() public {
        for (uint256 i = 1; i <= 3; ++i) {
            ConfigEpoch memory e = _next();
            e.modelId = bytes32(i);
            vm.prank(council);
            config.proposeConfig(e);
            vm.warp(block.timestamp + CONFIG_DELAY);
            config.applyConfig();
            assertEq(config.currentEpoch(), i);
        }
        assertEq(config.epoch(0).modelId, MODEL_ID);
        assertEq(config.epoch(2).modelId, bytes32(uint256(2)));
    }
}
