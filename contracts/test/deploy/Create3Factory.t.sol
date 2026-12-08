// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Create3Factory} from "../../src/deploy/Create3Factory.sol";
import {Deploy} from "../../script/Deploy.s.sol";
import {MockToken} from "../../src/test/MockToken.sol";

/// @notice A contract whose constructor always reverts.
contract Reverts {
    error No();

    constructor() {
        revert No();
    }
}

contract Create3FactoryTest is Test {
    Deploy internal script;
    Create3Factory internal f;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    /// @dev A fixed vector shared with pipeline/tests/test_scenarios.py (create3_address).
    address internal constant VECTOR_DEPLOYER = 0x1111111111111111111111111111111111111111;
    address internal constant VECTOR_GATE = 0xF2964089643119E97a9ACDb0f57cBec1bfE0473A;

    function setUp() public {
        script = new Deploy();
        f = Create3Factory(script.ensureCreate3Factory());
    }

    function _token() internal pure returns (bytes memory) {
        return abi.encodePacked(type(MockToken).creationCode, abi.encode("T", "T", uint8(18)));
    }

    /// @notice The factory is frozen: its creation code still has the pinned hash, and it lands at the pinned
    /// address through the deterministic deployment proxy.
    function test_factoryIsFrozenAndAtItsAddress() public view {
        assertEq(keccak256(type(Create3Factory).creationCode), script.CREATE3_FACTORY_INITCODE_HASH(), "frozen code");
        assertEq(address(f), script.create3Factory());
        assertEq(
            address(f),
            vm.computeCreate2Address(
                script.CREATE3_FACTORY_SALT(), keccak256(type(Create3Factory).creationCode), CREATE2_FACTORY
            )
        );
        assertGt(address(f).code.length, 0);
        assertEq(f.PROXY_INITCODE_HASH(), keccak256(hex"67363d3d37363d34f03d5260086018f3"));
    }

    function test_ensureIsIdempotent() public {
        assertEq(script.ensureCreate3Factory(), address(f));
    }

    function test_deployLandsAtAddressOf() public {
        bytes32 salt = keccak256("s");
        address want = f.addressOf(alice, salt);
        vm.prank(alice);
        address got = f.deploy(salt, _token());
        assertEq(got, want);
        assertEq(MockToken(got).decimals(), 18);
    }

    /// @notice The address depends on the caller and the salt only: not on the code, nor the caller's nonce.
    function test_addressIgnoresCodeAndNonce() public {
        bytes32 salt = keccak256("s");
        address want = f.addressOf(alice, salt);
        uint256 snap = vm.snapshotState();
        vm.setNonce(alice, 77);
        vm.prank(alice);
        assertEq(f.deploy(salt, abi.encodePacked(type(MockToken).creationCode, abi.encode("A", "B", uint8(6)))), want);
        vm.revertToState(snap);
        vm.prank(alice);
        assertEq(f.deploy(salt, _token()), want);
    }

    /// @notice Negative control: another caller with the same salt gets another address, so it cannot take alice's.
    function test_saltIsGuardedByCaller() public {
        bytes32 salt = keccak256("s");
        address a = f.addressOf(alice, salt);
        vm.prank(bob);
        address b = f.deploy(salt, _token());
        assertTrue(a != b);
        assertEq(a.code.length, 0, "alice's address still free");
        vm.prank(alice);
        assertEq(f.deploy(salt, _token()), a);
    }

    /// @notice Negative control: a salt is used once.
    function test_saltUsedOnce() public {
        bytes32 salt = keccak256("s");
        vm.startPrank(alice);
        f.deploy(salt, _token());
        vm.expectRevert(abi.encodeWithSelector(Create3Factory.ProxyFailed.selector, salt));
        f.deploy(salt, _token());
        vm.stopPrank();
    }

    /// @notice A failed creation reverts the whole call, so the address stays free for a later, good one.
    function test_failedCreateLeavesAddressFree() public {
        bytes32 salt = keccak256("s");
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(Create3Factory.DeployFailed.selector, salt));
        f.deploy(salt, type(Reverts).creationCode);
        vm.expectRevert(abi.encodeWithSelector(Create3Factory.DeployFailed.selector, salt));
        f.deploy(salt, "");
        assertEq(f.deploy(salt, _token()), f.addressOf(alice, salt));
        vm.stopPrank();
    }

    /// @notice Deploy.create3Address computes, without the factory, what the factory gives.
    function test_scriptComputesFactoryAddresses() public {
        bytes32 salt = script.create3Salt("label", "gate");
        assertEq(script.create3Address(alice, "label", "gate"), f.addressOf(alice, salt));
        vm.prank(alice);
        assertEq(f.deploy(salt, _token()), script.create3Address(alice, "label", "gate"));
    }

    /// @notice The vector pipeline/tests/test_scenarios.py checks against the Python mirror.
    function test_sharedVector() public view {
        assertEq(script.create3Factory(), 0x5823c46902a8Cf8867Cd2D9a77c13ffa018eA869, "factory");
        assertEq(script.create3Address(VECTOR_DEPLOYER, "vector", "gate"), VECTOR_GATE, "gate");
    }
}
