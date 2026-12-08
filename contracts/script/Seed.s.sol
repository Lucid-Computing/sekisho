// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {MockToken} from "../src/test/MockToken.sol";
import {MockRollupBridge} from "../src/bridge/MockRollupBridge.sol";

/// @title Seed
/// @notice Mints mock WETH and mock USDC to a user and deposits them into the bridge. Anvil only.
/// @dev Environment:
///   PRIVATE_KEY      the depositing user's key (required)
///   DEPLOYMENTS_OUT  JSON written by Deploy.s.sol (default: ../deployments/31337.json)
///   SEED_WETH, SEED_USDC   amounts in base units (defaults: 1,000 mWETH and 2,500,000 mUSDC)
contract Seed is Script {
    error NotAnvil(uint256 chainId);

    /// @notice Entry point for `forge script`.
    function run() external {
        if (block.chainid != 31337) revert NotAnvil(block.chainid);
        string memory json = vm.readFile(vm.envOr("DEPLOYMENTS_OUT", string("../deployments/31337.json")));
        MockToken weth = MockToken(vm.parseJsonAddress(json, ".weth"));
        MockToken usdc = MockToken(vm.parseJsonAddress(json, ".usdc"));
        MockRollupBridge bridge = MockRollupBridge(vm.parseJsonAddress(json, ".bridge"));
        uint256 wethAmount = vm.envOr("SEED_WETH", uint256(1_000 ether));
        uint256 usdcAmount = vm.envOr("SEED_USDC", uint256(2_500_000e6));

        uint256 pk = vm.envUint("PRIVATE_KEY");
        address user = vm.addr(pk);
        vm.startBroadcast(pk);
        _seed(bridge, weth, user, wethAmount);
        _seed(bridge, usdc, user, usdcAmount);
        vm.stopBroadcast();

        console2.log("depositor   ", user);
        console2.log("mWETH in bridge", weth.balanceOf(address(bridge)));
        console2.log("mUSDC in bridge", usdc.balanceOf(address(bridge)));
    }

    function _seed(MockRollupBridge bridge, MockToken token, address user, uint256 amount) internal {
        token.mint(user, amount);
        token.approve(address(bridge), amount);
        bridge.deposit(address(token), amount, user);
    }
}
