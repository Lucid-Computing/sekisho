// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Script} from "forge-std/Script.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {Verdict} from "../../src/gate/SekishoTypes.sol";

/// @notice Claim digest vector for `pipeline/tests/test_claim.py`. In forge's simulation only (no broadcast):
/// deploys the stack with the real PromptCodec and the given modelId and configHash, queues one withdrawal,
/// and returns what the gate computes. Not a test contract, so it does not enter the gas snapshot.
/// Run: `forge script test/claim/ClaimVector.s.sol --tc ClaimVector --sig "run(bytes32,bytes32)" <modelId> <configHash> --json`.
contract ClaimVector is Script {
    /// @notice The gate's request hashes and claim digests for withdrawal 1, for both verdicts.
    /// @param modelId The epoch-0 modelId.
    /// @param configHash The epoch-0 configHash.
    /// @return rhClean `requestHashOf(1, Clean)`.
    /// @return digestClean `claimDigestOf(1, Clean)`.
    /// @return rhSuspicious `requestHashOf(1, Suspicious)`.
    /// @return digestSuspicious `claimDigestOf(1, Suspicious)`.
    function run(bytes32 modelId, bytes32 configHash)
        external
        returns (bytes32 rhClean, bytes32 digestClean, bytes32 rhSuspicious, bytes32 digestSuspicious)
    {
        (SekishoGate gate, uint256 id) = _queueOne(_config(modelId, configHash));
        rhClean = gate.requestHashOf(id, Verdict.Clean);
        digestClean = gate.claimDigestOf(id, Verdict.Clean);
        rhSuspicious = gate.requestHashOf(id, Verdict.Suspicious);
        digestSuspicious = gate.claimDigestOf(id, Verdict.Suspicious);
    }

    function _config(bytes32 modelId, bytes32 configHash) internal returns (SekishoConfig) {
        PromptCodec codec = new PromptCodec();
        ConfigEpoch memory e0 = ConfigEpoch({
            modelId: modelId,
            configHash: configHash,
            policy: 1,
            codec: codec,
            templateHash: codec.templateHash(),
            verifier: new MockVerifier()
        });
        return new SekishoConfig(makeAddr("council"), 7 days, e0);
    }

    function _queueOne(SekishoConfig config) internal returns (SekishoGate gate, uint256 id) {
        address operator = makeAddr("operator");
        address user = makeAddr("user");
        address[] memory tokens = new address[](2);
        MockToken weth = new MockToken("Mock Wrapped Ether", "mWETH", 18);
        tokens[0] = address(weth);
        tokens[1] = address(new MockToken("Mock USD Coin", "mUSDC", 6));
        // The bridge needs the gate's address first. A helper deploys both, so its nonce predicts the gate.
        StackDeployer d = new StackDeployer();
        address predicted = vm.computeCreateAddress(address(d), vm.getNonce(address(d)) + 1);
        MockRollupBridge bridge;
        (bridge, gate) = d.deploy(operator, predicted, tokens, config);

        weth.mint(user, 100 ether);
        vm.startPrank(user);
        weth.approve(address(bridge), 100 ether);
        bridge.deposit(address(weth), 100 ether, user);
        vm.stopPrank();
        vm.prank(operator);
        id = bridge.finaliseWithdrawal(address(weth), 1 ether, user, keccak256("l2tx"));
    }
}

/// @notice Deploys a bridge and then its gate from one address, so the gate's address can be predicted.
contract StackDeployer {
    /// @notice Deploy the bridge, then the gate with the test parameters (7 days, 1 hour, 5%).
    /// @param operator The bridge operator.
    /// @param predictedGate The gate's address, predicted from this contract's nonce.
    /// @param tokens The registered tokens.
    /// @param config The config contract.
    /// @return bridge The bridge.
    /// @return gate The gate.
    function deploy(address operator, address predictedGate, address[] memory tokens, SekishoConfig config)
        external
        returns (MockRollupBridge bridge, SekishoGate gate)
    {
        bridge = new MockRollupBridge(operator, predictedGate, tokens);
        gate = new SekishoGate(address(bridge), config, 7 days, 1 hours, 500);
    }
}
