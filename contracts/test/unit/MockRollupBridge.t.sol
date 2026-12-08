// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Fixture} from "../utils/Fixture.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {Status, Verdict} from "../../src/gate/SekishoTypes.sol";

contract MockRollupBridgeTest is Fixture {
    function _list(address x) internal pure returns (address[] memory l) {
        l = new address[](1);
        l[0] = x;
    }

    function test_constructorChecks() public {
        vm.expectRevert(MockRollupBridge.ZeroAddress.selector);
        new MockRollupBridge(address(0), address(1), _list(address(weth)));
        vm.expectRevert(MockRollupBridge.ZeroAddress.selector);
        new MockRollupBridge(operator, address(0), _list(address(weth)));
        vm.expectRevert(MockRollupBridge.BadTokenList.selector);
        new MockRollupBridge(operator, address(1), new address[](0));
        vm.expectRevert(MockRollupBridge.ZeroAddress.selector);
        new MockRollupBridge(operator, address(1), _list(address(0)));
        address[] memory dup = new address[](2);
        dup[0] = address(weth);
        dup[1] = address(weth);
        vm.expectRevert(MockRollupBridge.BadTokenList.selector);
        new MockRollupBridge(operator, address(1), dup);
        address[] memory many = new address[](101);
        for (uint256 i; i < 101; ++i) {
            many[i] = address(uint160(i + 1));
        }
        vm.expectRevert(MockRollupBridge.BadTokenList.selector);
        new MockRollupBridge(operator, address(1), many);
    }

    function test_tokenRegistry() public {
        assertEq(bridge.tokenCount(), 2);
        assertEq(bridge.tokenAt(0), address(weth));
        assertEq(bridge.tokenAt(1), address(usdc));
        assertEq(bridge.tokenIndexOf(address(weth)), 0);
        assertEq(bridge.tokenIndexOf(address(usdc)), 1);
        assertTrue(bridge.isRegistered(address(usdc)));
        assertFalse(bridge.isRegistered(address(1)));
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.UnknownToken.selector, address(1)));
        bridge.tokenIndexOf(address(1));
        assertEq(bridge.operator(), operator);
        assertEq(bridge.gate(), address(gate));
    }

    function test_deposit() public {
        weth.mint(user, 5 ether);
        vm.startPrank(user);
        weth.approve(address(bridge), 5 ether);
        vm.expectEmit(address(bridge));
        emit MockRollupBridge.Deposited(address(weth), user, alice, 5 ether);
        bridge.deposit(address(weth), 5 ether, alice);
        vm.stopPrank();
        assertEq(bridge.totalDeposited(address(weth)), 5 ether);
        assertEq(weth.balanceOf(address(bridge)), 5 ether);
    }

    function test_depositChecks() public {
        MockToken other = new MockToken("x", "x", 18);
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.UnknownToken.selector, address(other)));
        bridge.deposit(address(other), 1, user);
        vm.expectRevert(MockRollupBridge.ZeroAmount.selector);
        bridge.deposit(address(weth), 0, user);
        vm.prank(user);
        vm.expectRevert(MockToken.InsufficientAllowance.selector);
        bridge.deposit(address(weth), 1, user);
    }

    function test_finaliseWithdrawalQueuesInGate() public {
        _deposit(weth, 100 ether);
        vm.prank(operator);
        vm.expectEmit(address(bridge));
        emit MockRollupBridge.WithdrawalFinalised(1, address(weth), 1 ether, alice, bytes32("l2"));
        uint256 id = bridge.finaliseWithdrawal(address(weth), 1 ether, alice, bytes32("l2"));
        assertEq(id, 1);
        (address t, uint256 amount, address r, bool paid) = bridge.withdrawals(id);
        assertEq(t, address(weth));
        assertEq(amount, 1 ether);
        assertEq(r, alice);
        assertFalse(paid);
        assertEq(uint8(gate.statusOf(id)), uint8(Status.Pending));
    }

    function test_finaliseWithdrawalChecks() public {
        vm.expectRevert(MockRollupBridge.NotOperator.selector);
        bridge.finaliseWithdrawal(address(weth), 1, alice, 0);
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.UnknownToken.selector, address(1)));
        bridge.finaliseWithdrawal(address(1), 1, alice, 0);
        vm.expectRevert(MockRollupBridge.ZeroAmount.selector);
        bridge.finaliseWithdrawal(address(weth), 0, alice, 0);
        vm.expectRevert(MockRollupBridge.ZeroAddress.selector);
        bridge.finaliseWithdrawal(address(weth), 1, address(0), 0);
        vm.stopPrank();
    }

    function test_payoutOnlyGate() public {
        _deposit(weth, 100 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        vm.expectRevert(MockRollupBridge.NotGate.selector);
        bridge.payout(id);
        vm.prank(operator);
        vm.expectRevert(MockRollupBridge.NotGate.selector);
        bridge.payout(id);
    }

    function test_payoutUnknownOrPaid() public {
        vm.prank(address(gate));
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.NotPayable.selector, uint256(9)));
        bridge.payout(9);

        _deposit(weth, 100 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        vm.prank(address(gate));
        bridge.payout(id);
        assertEq(weth.balanceOf(alice), 1 ether);
        assertEq(bridge.totalPaidOut(address(weth)), 1 ether);
        vm.prank(address(gate));
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.NotPayable.selector, id));
        bridge.payout(id);
    }

    function test_payoutRevertsWhenBalanceShort() public {
        _deposit(weth, 1 ether);
        uint256 id = _queue(weth, 2 ether, alice);
        vm.prank(address(gate));
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.InsufficientFunds.selector, id));
        bridge.payout(id);
    }

    /// @dev S4 holds even if someone sends tokens to the bridge without depositing.
    function test_payoutCannotExceedDepositsEvenWithDonation() public {
        _deposit(weth, 1 ether);
        weth.mint(address(bridge), 10 ether); // donation, not a deposit
        uint256 id = _queue(weth, 2 ether, alice);
        vm.prank(address(gate));
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.InsufficientFunds.selector, id));
        bridge.payout(id);
    }

    /// @dev End to end through the gate: a released withdrawal pays the recipient once.
    function test_gateReleasePays() public {
        _deposit(usdc, 1_000_000e6);
        uint256 id = _queue(usdc, 100e6, bob);
        _submitValid(id, Verdict.Clean);
        assertEq(usdc.balanceOf(bob), 100e6);
        (,,, bool paid) = bridge.withdrawals(id);
        assertTrue(paid);
    }
}
