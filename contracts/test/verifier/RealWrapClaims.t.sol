// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {Verdict} from "../../src/gate/SekishoTypes.sol";
import {ZkVmVerifier} from "../../src/verifier/ZkVmVerifier.sol";

/// @notice The claims the real wraps of M4 commit, pinned before any proving. On the devnet deployment with
/// VERIFIER=zkvm, the production program key, FlashProve's published Maverick commitment ID and the config hash
/// of the M3 configuration files, the gate's claim digest for D1 (withdrawal 1, CLEAN) and D2 (withdrawal 5,
/// SUSPICIOUS) must equal what the production aggregation guest commits on the M3 proofs.
/// @dev The expected digests are `sekisho-wrap digest` on the cases built from the release
/// m3-proofs-2026-12-04 (docs/spikes/S1-results.md, "Real wraps"). If this test fails, a wrap of the M3 proofs
/// would be refused by the gate: do not spend on proving until it passes.
contract RealWrapClaimsTest is Test, Deploy {
    // Anvil's public default accounts (test keys, Anvil only), as in scripts/devnet.sh.
    address internal constant DEVNET_DEPLOYER = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266; // account 0
    address internal constant DEVNET_COUNCIL = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; // account 1
    address internal constant DEVNET_OPERATOR = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC; // account 2
    address internal constant DEVNET_DEPOSITOR = 0x90F79bf6EB2c4f870365E785982E1f101E93b906; // account 3
    address internal constant DEVNET_GATE = 0x0165878A594ca255338adfa4d48449f69242Eb8F;

    /// @dev FlashProve's published commitment ID for Maverick (docs/COMMITMENT.md), as the 32 bytes its hex writes.
    bytes32 internal constant MAVERICK_MODEL_ID = 0xc7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46;
    /// @dev configHash of policy.txt, KL.bin, layout.txt from the M3 release (docs/COMMITMENT.md).
    bytes32 internal constant M3_CONFIG_HASH = 0x11892b6a01455f55b89df1d5bf327d7560faca10530fbbb393b6841332f24224;

    /// @dev `sekisho-wrap digest` on case D1 (D1.req, D1.proof of the M3 release).
    bytes32 internal constant D1_CLAIM = 0xac673511c047c4a51f453fc4176e758bafd7b35501ac72b1a396ccf026b4b665;
    /// @dev `sekisho-wrap digest` on case D2 (D2.req, D2.proof of the M3 release).
    bytes32 internal constant D2_CLAIM = 0x648223e148f53a7e7043d13d2208fc2dcc4b07711d7463952d7f27ea50dd43a2;
    uint256 internal constant D1_ID = 1;
    uint256 internal constant D2_ID = 5;

    Deployment internal d;
    SekishoGate internal gate;

    function _deployReal() internal {
        assertEq(block.chainid, ANVIL_CHAIN_ID);
        Params memory p = Params({
            deployer: DEVNET_DEPLOYER,
            council: DEVNET_COUNCIL,
            operator: DEVNET_OPERATOR,
            codec: address(0),
            verifier: address(0),
            modelId: MAVERICK_MODEL_ID,
            configHash: M3_CONFIG_HASH,
            lock: 7 days,
            grace: 1 hours,
            configDelay: 7 days,
            fastCapBps: 500
        });
        ZkVmParams memory z = ZkVmParams({enabled: true, sp1Verifier: address(0), programVKey: PRODUCTION_PROGRAM_VKEY});
        vm.startBroadcast(DEVNET_DEPLOYER);
        d = deploy(p, z);
        vm.stopBroadcast();
        gate = SekishoGate(d.gate);
        assertEq(d.gate, DEVNET_GATE, "the zkvm path keeps the devnet gate address");
    }

    function _seed(MockToken token, uint256 amount) internal {
        vm.startPrank(DEVNET_DEPOSITOR);
        token.mint(DEVNET_DEPOSITOR, amount);
        token.approve(d.bridge, amount);
        MockRollupBridge(d.bridge).deposit(address(token), amount, DEVNET_DEPOSITOR);
        vm.stopPrank();
    }

    function _key(uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".withdrawals[", vm.toString(i), "].", field);
    }

    /// @dev Deploy, seed the scenario's deposits and post all its withdrawals at their timestamps.
    function _replay(string memory name) internal returns (string memory json) {
        json = vm.readFile(string.concat("../fixtures/scenarios/", name, ".json"));
        _deployReal();
        _seed(MockToken(d.weth), vm.parseJsonUint(json, ".deposits[0].amount"));
        _seed(MockToken(d.usdc), vm.parseJsonUint(json, ".deposits[1].amount"));
        for (uint256 i; vm.keyExistsJson(json, _key(i, "id")); ++i) {
            assertEq(vm.parseJsonString(json, _key(i, "token")), "WETH");
            vm.warp(vm.parseJsonUint(json, _key(i, "timestamp")));
            vm.prank(DEVNET_OPERATOR);
            uint256 id = MockRollupBridge(d.bridge)
                .finaliseWithdrawal(
                    d.weth,
                    vm.parseJsonUint(json, _key(i, "amount")),
                    vm.parseJsonAddress(json, _key(i, "recipient")),
                    vm.parseJsonBytes32(json, _key(i, "l2_tx_hash"))
                );
            assertEq(id, vm.parseJsonUint(json, _key(i, "id")));
        }
    }

    function test_realDeploymentPinsTheProductionKeyAndModel() public {
        _deployReal();
        ConfigEpoch memory e0 = SekishoConfig(d.config).epoch(0);
        assertEq(e0.modelId, MAVERICK_MODEL_ID);
        assertEq(e0.configHash, M3_CONFIG_HASH);
        assertEq(e0.policy, 1, "exact match");
        assertEq(ZkVmVerifier(d.verifier).PROGRAM_VKEY(), PRODUCTION_PROGRAM_VKEY);
        assertEq(ZkVmVerifier(d.verifier).route(), bytes32("sp1-groth16"));
    }

    function test_D1CleanClaimIsWhatTheGuestCommits() public {
        string memory json = _replay("D1");
        assertEq(vm.parseJsonUint(json, ".primary_withdrawal_id"), D1_ID);
        assertEq(
            gate.requestHashOf(D1_ID, Verdict.Clean), vm.parseJsonBytes32(json, ".withdrawals[0].request_hash.CLEAN")
        );
        assertEq(gate.claimDigestOf(D1_ID, Verdict.Clean), D1_CLAIM);
        assertTrue(gate.claimDigestOf(D1_ID, Verdict.Suspicious) != D1_CLAIM, "verdict is bound");
    }

    function test_D2SuspiciousClaimIsWhatTheGuestCommits() public {
        string memory json = _replay("D2");
        assertEq(vm.parseJsonUint(json, ".primary_withdrawal_id"), D2_ID);
        assertEq(
            gate.requestHashOf(D2_ID, Verdict.Suspicious),
            vm.parseJsonBytes32(json, ".withdrawals[4].request_hash.SUSPICIOUS")
        );
        assertEq(gate.claimDigestOf(D2_ID, Verdict.Suspicious), D2_CLAIM);
        assertTrue(gate.claimDigestOf(D2_ID, Verdict.Clean) != D2_CLAIM, "verdict is bound");
    }
}
