// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {Features, Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {IInferenceVerifier} from "../../src/verifier/IInferenceVerifier.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {StubCodec} from "./StubCodec.sol";

/// @notice Deploys the full stack with a StubCodec and a MockVerifier, and offers helpers.
abstract contract Fixture is Test {
    uint64 internal constant LOCK = 7 days;
    uint64 internal constant GRACE = 1 hours;
    uint64 internal constant CONFIG_DELAY = 7 days;
    uint16 internal constant CAP_BPS = 500;
    uint8 internal constant POLICY = 1;

    bytes32 internal constant MODEL_ID = keccak256("test.model");
    bytes32 internal constant CONFIG_HASH = keccak256("test.config");
    bytes32 internal constant TEMPLATE_HASH = keccak256("test.template");
    bytes32 internal constant CLAIM_TAG = keccak256("sekisho.claim.v1");

    address internal council = makeAddr("council");
    address internal operator = makeAddr("operator");
    address internal user = makeAddr("user");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    struct Stack {
        MockRollupBridge bridge;
        SekishoGate gate;
        SekishoConfig config;
    }

    MockToken internal weth;
    MockToken internal usdc;
    IPromptCodec internal codec;
    MockVerifier internal verifier;
    MockRollupBridge internal bridge;
    SekishoGate internal gate;
    SekishoConfig internal config;

    function setUp() public virtual {
        vm.warp(1_800_000_000); // a realistic timestamp, far from hour 0
        weth = new MockToken("Mock Wrapped Ether", "mWETH", 18);
        usdc = new MockToken("Mock USD Coin", "mUSDC", 6);
        codec = _newCodec();
        verifier = new MockVerifier();
        Stack memory s = deployStack(_epoch(codec, verifier));
        bridge = s.bridge;
        gate = s.gate;
        config = s.config;
    }

    /// @dev The codec every test runs against. Swap in the real PromptCodec here; the gate, binding and
    /// invariant tests only use the IPromptCodec interface.
    function _newCodec() internal virtual returns (IPromptCodec) {
        return new StubCodec(TEMPLATE_HASH);
    }

    function _epoch(IPromptCodec c, IInferenceVerifier v) internal view returns (ConfigEpoch memory) {
        return ConfigEpoch({
            modelId: MODEL_ID,
            configHash: CONFIG_HASH,
            policy: POLICY,
            codec: c,
            templateHash: c.templateHash(),
            verifier: v
        });
    }

    function deployStack(ConfigEpoch memory e0) internal returns (Stack memory s) {
        return deployStack(e0, LOCK, GRACE);
    }

    /// @dev The stack with the default two tokens and the given LOCK and GRACE.
    function deployStack(ConfigEpoch memory e0, uint64 lock, uint64 grace) internal returns (Stack memory s) {
        address[] memory tokens = new address[](2);
        tokens[0] = address(weth);
        tokens[1] = address(usdc);
        return deployStack(e0, tokens, lock, grace);
    }

    /// @dev The stack with the given registered tokens, LOCK and GRACE.
    function deployStack(ConfigEpoch memory e0, address[] memory tokens, uint64 lock, uint64 grace)
        internal
        returns (Stack memory s)
    {
        s.config = new SekishoConfig(council, CONFIG_DELAY, e0);
        address predictedGate = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        s.bridge = new MockRollupBridge(operator, predictedGate, tokens);
        s.gate = new SekishoGate(address(s.bridge), s.config, lock, grace, CAP_BPS);
        assertEq(address(s.gate), predictedGate, "gate address prediction");
    }

    // ------------------------------------------------------------ actions

    function _deposit(MockRollupBridge b, MockToken token, uint256 amount) internal {
        token.mint(user, amount);
        vm.startPrank(user);
        token.approve(address(b), amount);
        b.deposit(address(token), amount, user);
        vm.stopPrank();
    }

    function _deposit(MockToken token, uint256 amount) internal {
        _deposit(bridge, token, amount);
    }

    function _queue(MockRollupBridge b, MockToken token, uint256 amount, address to) internal returns (uint256 id) {
        vm.prank(operator);
        id = b.finaliseWithdrawal(address(token), amount, to, keccak256(abi.encode(amount, to, block.timestamp)));
    }

    function _queue(MockToken token, uint256 amount, address to) internal returns (uint256 id) {
        return _queue(bridge, token, amount, to);
    }

    /// @dev Submit with a "valid proof" of the gate's own digest for (id, v).
    function _submitValid(uint256 id, Verdict v) internal {
        verifier.setExpected(gate.claimDigestOf(id, v));
        gate.submitVerdict(id, v, "");
    }

    // ------------------------------------------------------------ independent digest model

    function _digest(bytes32 modelId, bytes32 configHash, bytes32 requestHash, uint8 policy)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(CLAIM_TAG, modelId, configHash, requestHash, policy));
    }

    function _requestHash(IPromptCodec c, uint256 chainId, address g, uint256 id, Features memory f, Verdict v)
        internal
        view
        returns (bytes32)
    {
        return c.requestHash(chainId, g, id, f, v);
    }

    function _status(uint256 id) internal view returns (Status) {
        return gate.statusOf(id);
    }
}
