// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ScenariosTest} from "./Scenarios.t.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {Verdict} from "../../src/gate/SekishoTypes.sol";

/// @notice Replays the Sepolia scenario fixtures (fixtures/scenarios/sepolia/D1.json, D2.json) through the stack as
/// the public demo deploys it: Deploy.s.sol's CREATE3 path, chain id 11155111, sent by the fixtures' deployer with
/// CREATE3_LABEL sepolia-<name>-v1, the zkvm route with the production key. It checks the gate lands at the address
/// the fixture pins, and that the stored features and request hashes equal the fixture's. Each scenario gets its
/// own stack, as the fixtures assume. Skipped until the Sepolia fixtures exist
/// (`uv run python -m sekisho.scenarios_gen --sepolia-deployer 0x...`).
/// @dev The proofs for the public demo are made from these fixtures, before the deployment. A change to the CREATE3
/// path, the factory, the seed amounts, the gate's feature rules or the codec fails this test.
contract SepoliaScenariosTest is ScenariosTest {
    uint256 internal constant SEPOLIA_CHAIN_ID = 11155111;

    function _fixturePath(string memory name) internal pure override returns (string memory) {
        return string.concat("../fixtures/scenarios/sepolia/", name, ".json");
    }

    /// @dev The epoch's model ID and config hash. They are not part of the request, so the replay uses
    /// placeholders; the real-wrap test (test/verifier/RealWrapSepolia.t.sol) sets the real ones.
    function _epochIds() internal view virtual returns (bytes32 modelId, bytes32 configHash) {
        return (keccak256("model id: not part of the request"), keccak256("config hash: not part of the request"));
    }

    function _deployFor(string memory name, string memory json) internal virtual override {
        vm.chainId(SEPOLIA_CHAIN_ID);
        address deployer = vm.parseJsonAddress(json, ".domain.deployer");
        string memory label = vm.parseJsonString(json, ".domain.create3_label");
        assertEq(label, string.concat("sepolia-", name, "-v1"), "label");
        assertEq(vm.parseJsonAddress(json, ".domain.create3_factory"), create3Factory(), "factory");
        (bytes32 modelId, bytes32 configHash) = _epochIds();
        Params memory p = Params({
            deployer: deployer,
            council: DEVNET_COUNCIL,
            operator: DEVNET_OPERATOR,
            codec: address(0),
            verifier: address(0),
            modelId: modelId,
            configHash: configHash,
            lock: 7 days,
            grace: 1 hours,
            configDelay: 7 days,
            fastCapBps: 500
        });
        ZkVmParams memory z = ZkVmParams({enabled: true, sp1Verifier: address(0), programVKey: PRODUCTION_PROGRAM_VKEY});
        vm.startBroadcast(deployer);
        d = deploy(p, z, Create3Params({enabled: true, label: label}));
        vm.stopBroadcast();
        assertEq(d.gate, create3Address(deployer, label, "gate"));
    }

    function _checkDomain(string memory json) internal view override {
        // Operator and depositor are not part of the request: the fixture leaves them open.
        assertTrue(vm.keyExistsJson(json, ".domain.operator_note"), "operator unbound");
        assertTrue(d.gate != vm.parseJsonAddress(vm.readFile("../fixtures/scenarios/D1.json"), ".domain.gate"));
    }

    function _checkVectors(string memory, uint256 primary) internal view override {
        // No forge vectors for Sepolia; the primary is the last withdrawal of the scenario.
        assertEq(primary, SekishoGate(d.gate).withdrawalCount());
        assertTrue(SekishoGate(d.gate).requestHashOf(primary, Verdict.Clean) != bytes32(0));
    }

    function _skipWithoutFixtures() internal {
        if (!vm.exists("../fixtures/scenarios/sepolia/D1.json")) vm.skip(true);
    }

    function test_scenario_D1() public override {
        _skipWithoutFixtures();
        _replay("D1");
    }

    function test_scenario_D2() public override {
        _skipWithoutFixtures();
        _replay("D2");
    }

    /// @dev The two scenarios sit on two different gates, so each starts its withdrawal ids at 1.
    function test_scenariosHaveTheirOwnGates() public {
        _skipWithoutFixtures();
        string memory a = vm.readFile(_fixturePath("D1"));
        string memory b = vm.readFile(_fixturePath("D2"));
        assertTrue(vm.parseJsonAddress(a, ".domain.gate") != vm.parseJsonAddress(b, ".domain.gate"));
        assertEq(vm.parseJsonAddress(a, ".domain.deployer"), vm.parseJsonAddress(b, ".domain.deployer"));
    }
}
