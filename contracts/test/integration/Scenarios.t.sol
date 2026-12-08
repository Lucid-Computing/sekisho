// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {Features, Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {CodecVectors} from "../codec/CodecVectors.sol";

/// @notice Replays the scenario fixtures (fixtures/scenarios/D1.json, D2.json) through the stack exactly as
/// scripts/devnet.sh deploys it, and checks the gate's stored features and request hashes equal the fixture's.
/// @dev The deployment is Deploy.deploy sent by Anvil account 0 from nonce 0 with devnet.sh's roles, so the
/// gate gets the address the fixtures pin. Deposits are Seed.s.sol's defaults from account 3. Each withdrawal is
/// posted by the operator at the fixture's timestamp. A change to the deploy order, the seed amounts, the gate's
/// feature rules or the codec makes this test fail until the fixtures are regenerated
/// (`uv run python -m sekisho.scenarios_gen`).
contract ScenariosTest is Test, Deploy {
    // Anvil's public default accounts (test keys, Anvil only), as in scripts/devnet.sh.
    address internal constant DEVNET_DEPLOYER = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266; // account 0
    address internal constant DEVNET_COUNCIL = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8; // account 1
    address internal constant DEVNET_OPERATOR = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC; // account 2
    address internal constant DEVNET_DEPOSITOR = 0x90F79bf6EB2c4f870365E785982E1f101E93b906; // account 3
    // Seed.s.sol defaults.
    uint256 internal constant SEED_WETH = 1_000 ether;
    uint256 internal constant SEED_USDC = 2_500_000e6;

    /// @notice A scenario names a token symbol the devnet does not deploy.
    error UnknownSymbol(string symbol);

    Deployment internal d;

    function _deployLikeDevnet() internal {
        assertEq(block.chainid, ANVIL_CHAIN_ID);
        assertEq(vm.getNonce(DEVNET_DEPLOYER), 0, "fresh deployer");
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
        vm.startBroadcast(DEVNET_DEPLOYER);
        d = deploy(p);
        vm.stopBroadcast();
    }

    function _seedLikeDevnet() internal {
        _seed(MockToken(d.weth), SEED_WETH);
        _seed(MockToken(d.usdc), SEED_USDC);
    }

    function _seed(MockToken token, uint256 amount) internal {
        vm.startPrank(DEVNET_DEPOSITOR);
        token.mint(DEVNET_DEPOSITOR, amount);
        token.approve(d.bridge, amount);
        MockRollupBridge(d.bridge).deposit(address(token), amount, DEVNET_DEPOSITOR);
        vm.stopPrank();
    }

    function _token(string memory symbol) internal view returns (address) {
        bytes32 s = keccak256(bytes(symbol));
        if (s == keccak256("WETH")) return d.weth;
        if (s == keccak256("USDC")) return d.usdc;
        revert UnknownSymbol(symbol);
    }

    function _key(uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".withdrawals[", vm.toString(i), "].", field);
    }

    function _expectedFeatures(string memory json, uint256 i) internal pure returns (Features memory f) {
        f.tokenIndex = uint16(vm.parseJsonUint(json, _key(i, "expected_features.tokenIndex")));
        f.amountBps = uint32(vm.parseJsonUint(json, _key(i, "expected_features.amountBps")));
        f.outflow1hBps = uint32(vm.parseJsonUint(json, _key(i, "expected_features.outflow1hBps")));
        f.outflow24hBps = uint32(vm.parseJsonUint(json, _key(i, "expected_features.outflow24hBps")));
        f.count1h = uint16(vm.parseJsonUint(json, _key(i, "expected_features.count1h")));
        f.newRecipient = vm.parseJsonBool(json, _key(i, "expected_features.newRecipient"));
    }

    /// @dev The fixture file of scenario `name`. SepoliaScenarios.t.sol overrides the four hooks below.
    function _fixturePath(string memory name) internal view virtual returns (string memory) {
        return string.concat("../fixtures/scenarios/", name, ".json");
    }

    /// @dev Deploy the stack the fixture's domain names.
    function _deployFor(string memory, string memory) internal virtual {
        _deployLikeDevnet();
    }

    /// @dev Checks on the domain beyond chain id and gate.
    function _checkDomain(string memory json) internal view virtual {
        assertEq(vm.parseJsonAddress(json, ".domain.deployer"), DEVNET_DEPLOYER, "deployer");
        assertEq(vm.parseJsonAddress(json, ".domain.operator"), DEVNET_OPERATOR, "operator");
        assertEq(vm.parseJsonAddress(json, ".deposits[0].depositor"), DEVNET_DEPOSITOR);
        assertEq(d.gate, CodecVectors.GATE, "CodecVectors gate");
    }

    /// @dev The primary withdrawal against the generated forge vectors.
    function _checkVectors(string memory name, uint256 primary) internal view virtual {
        SekishoGate gate = SekishoGate(d.gate);
        if (keccak256(bytes(name)) == keccak256("D1")) {
            assertEq(primary, CodecVectors.D1_ID);
            assertEq(gate.requestHashOf(primary, Verdict.Clean), CodecVectors.D1_HASH_CLEAN);
            assertEq(gate.requestHashOf(primary, Verdict.Suspicious), CodecVectors.D1_HASH_SUSPICIOUS);
        } else {
            assertEq(primary, CodecVectors.D2_ID);
            assertEq(gate.requestHashOf(primary, Verdict.Clean), CodecVectors.D2_HASH_CLEAN);
            assertEq(gate.requestHashOf(primary, Verdict.Suspicious), CodecVectors.D2_HASH_SUSPICIOUS);
        }
    }

    function _replay(string memory name) internal {
        string memory json = vm.readFile(_fixturePath(name));
        _deployFor(name, json);

        // The domain the fixture pins is this deployment.
        assertEq(vm.parseJsonUint(json, ".domain.chain_id"), block.chainid, "chain id");
        assertEq(vm.parseJsonAddress(json, ".domain.gate"), d.gate, "gate address");
        _checkDomain(json);
        bytes32 th = SekishoConfig(d.config).epoch(0).codec.templateHash();
        assertEq(vm.parseJsonBytes32(json, ".template_hash"), th, "template hash");
        assertEq(SekishoConfig(d.config).epoch(0).templateHash, th, "epoch 0 pins the codec's template");
        assertEq(th, PromptCodec(d.codec).templateHash());

        // Deposits: the fixture's are Seed.s.sol's defaults.
        assertEq(vm.parseJsonString(json, ".deposits[0].token"), "WETH");
        assertEq(vm.parseJsonUint(json, ".deposits[0].amount"), SEED_WETH, "WETH deposit = Seed default");
        assertEq(vm.parseJsonString(json, ".deposits[1].token"), "USDC");
        assertEq(vm.parseJsonUint(json, ".deposits[1].amount"), SEED_USDC, "USDC deposit = Seed default");
        _seedLikeDevnet();

        SekishoGate gate = SekishoGate(d.gate);
        ConfigEpoch memory e0 = SekishoConfig(d.config).epoch(0);
        uint256 count;
        while (vm.keyExistsJson(json, _key(count, "id"))) ++count;
        uint256[] memory ids = new uint256[](count);
        for (uint256 i; i < count; ++i) {
            ids[i] = vm.parseJsonUint(json, _key(i, "id"));
        }
        assertGt(ids.length, 0);
        for (uint256 i; i < ids.length; ++i) {
            address token = _token(vm.parseJsonString(json, _key(i, "token")));
            vm.warp(vm.parseJsonUint(json, _key(i, "timestamp")));
            assertEq(
                MockToken(token).balanceOf(d.bridge),
                vm.parseJsonUint(json, _key(i, "bridge_balance_at_queue")),
                "bridge balance at queue"
            );
            vm.prank(DEVNET_OPERATOR);
            uint256 wid = MockRollupBridge(d.bridge)
                .finaliseWithdrawal(
                    token,
                    vm.parseJsonUint(json, _key(i, "amount")),
                    vm.parseJsonAddress(json, _key(i, "recipient")),
                    vm.parseJsonBytes32(json, _key(i, "l2_tx_hash"))
                );
            assertEq(wid, ids[i], "withdrawal id");
            assertEq(uint8(gate.statusOf(wid)), uint8(Status.Pending));
            assertEq(gate.getWithdrawal(wid).configEpoch, 0);

            Features memory got = gate.featuresOf(wid);
            Features memory want = _expectedFeatures(json, i);
            assertEq(got.tokenIndex, want.tokenIndex, "tokenIndex");
            assertEq(got.tokenIndex, vm.parseJsonUint(json, _key(i, "token_index")), "token_index");
            assertEq(got.amountBps, want.amountBps, "amountBps");
            assertEq(got.outflow1hBps, want.outflow1hBps, "outflow1hBps");
            assertEq(got.outflow24hBps, want.outflow24hBps, "outflow24hBps");
            assertEq(got.count1h, want.count1h, "count1h");
            assertEq(got.newRecipient, want.newRecipient, "newRecipient");

            bytes32 clean = vm.parseJsonBytes32(json, _key(i, "request_hash.CLEAN"));
            bytes32 susp = vm.parseJsonBytes32(json, _key(i, "request_hash.SUSPICIOUS"));
            assertEq(gate.requestHashOf(wid, Verdict.Clean), clean, "request hash CLEAN");
            assertEq(gate.requestHashOf(wid, Verdict.Suspicious), susp, "request hash SUSPICIOUS");
            assertEq(
                gate.claimDigestOf(wid, Verdict.Clean),
                keccak256(abi.encode(keccak256("sekisho.claim.v1"), e0.modelId, e0.configHash, clean, e0.policy))
            );
            assertEq(
                gate.claimDigestOf(wid, Verdict.Suspicious),
                keccak256(abi.encode(keccak256("sekisho.claim.v1"), e0.modelId, e0.configHash, susp, e0.policy))
            );
        }
        assertEq(gate.withdrawalCount(), ids.length);

        // The primary withdrawal matches the generated forge vectors too.
        _checkVectors(name, vm.parseJsonUint(json, ".primary_withdrawal_id"));
    }

    function test_scenario_D1() public virtual {
        _replay("D1");
    }

    function test_scenario_D2() public virtual {
        _replay("D2");
    }
}
