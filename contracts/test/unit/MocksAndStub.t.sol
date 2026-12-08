// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {Features, Verdict} from "../../src/gate/SekishoTypes.sol";
import {StubCodec} from "../utils/StubCodec.sol";

contract MockTokenTest is Test {
    MockToken internal t;
    address internal a = makeAddr("a");
    address internal b = makeAddr("b");

    function setUp() public {
        t = new MockToken("Mock USD Coin", "mUSDC", 6);
    }

    function test_metadata() public view {
        assertEq(t.name(), "Mock USD Coin");
        assertEq(t.symbol(), "mUSDC");
        assertEq(t.decimals(), 6);
    }

    function test_mintTransferApprove() public {
        t.mint(a, 100);
        assertEq(t.totalSupply(), 100);
        vm.prank(a);
        assertTrue(t.transfer(b, 40));
        assertEq(t.balanceOf(a), 60);
        assertEq(t.balanceOf(b), 40);
        vm.prank(a);
        t.approve(b, 50);
        vm.prank(b);
        assertTrue(t.transferFrom(a, b, 50));
        assertEq(t.allowance(a, b), 0);
        assertEq(t.balanceOf(b), 90);
    }

    function test_infiniteAllowanceNotSpent() public {
        t.mint(a, 10);
        vm.prank(a);
        t.approve(b, type(uint256).max);
        vm.prank(b);
        t.transferFrom(a, b, 10);
        assertEq(t.allowance(a, b), type(uint256).max);
    }

    function test_revertsWithoutBalanceOrAllowance() public {
        vm.prank(a);
        vm.expectRevert(MockToken.InsufficientBalance.selector);
        t.transfer(b, 1);
        t.mint(a, 10);
        vm.prank(b);
        vm.expectRevert(MockToken.InsufficientAllowance.selector);
        t.transferFrom(a, b, 1);
    }
}

contract MockVerifierTest is Test {
    MockVerifier internal v;

    function setUp() public {
        v = new MockVerifier();
    }

    function test_defaultRejects() public view {
        assertFalse(v.verify(bytes32(uint256(1)), ""));
        assertEq(v.route(), bytes32("mock"));
    }

    function test_modes() public {
        v.setMode(MockVerifier.Mode.AcceptAll);
        assertTrue(v.verify(bytes32(uint256(7)), ""));
        v.setExpected(bytes32(uint256(7)));
        assertTrue(v.verify(bytes32(uint256(7)), ""));
        assertFalse(v.verify(bytes32(uint256(8)), ""));
        v.setMode(MockVerifier.Mode.Revert);
        vm.expectRevert(MockVerifier.MockRevert.selector);
        v.verify(bytes32(uint256(7)), "");
    }

    function test_refusesDeployOutsideAnvil() public {
        vm.chainId(11155111);
        vm.expectRevert(abi.encodeWithSelector(MockVerifier.NotAnvil.selector, uint256(11155111)));
        new MockVerifier();
    }
}

/// @notice The stub codec must hash the exact request file of its own tokens, and every input must matter.
contract StubCodecTest is Test {
    StubCodec internal c;

    function setUp() public {
        c = new StubCodec(keccak256("t"));
    }

    function _f() internal pure returns (Features memory) {
        return Features(1, 250, 300, 900, 3, true);
    }

    /// @dev Reference encoding: T tokens, r, e, each uint32 little-endian.
    function _referenceHash(uint32[] memory tokens, uint32 r, uint32 e) internal pure returns (bytes32) {
        bytes memory file = new bytes(4 * (tokens.length + 2));
        for (uint256 i; i < tokens.length + 2; ++i) {
            uint32 x = i < tokens.length ? tokens[i] : (i == tokens.length ? r : e);
            for (uint256 k; k < 4; ++k) {
                file[4 * i + k] = bytes1(uint8(x >> (8 * k)));
            }
        }
        return keccak256(file);
    }

    function test_requestHashIsExactFileHash() public view {
        (uint32[] memory tokens, uint32 r, uint32 e) = c.requestTokens(31337, address(0xBEEF), 1, _f(), Verdict.Clean);
        assertEq(tokens.length, 1024);
        assertLt(e, 1024);
        assertEq(c.requestHash(31337, address(0xBEEF), 1, _f(), Verdict.Clean), _referenceHash(tokens, r, e));
    }

    function test_rejectsNoneVerdict() public {
        vm.expectRevert(StubCodec.InvalidVerdict.selector);
        c.requestHash(1, address(1), 1, _f(), Verdict.None);
    }

    function testFuzz_everyInputMatters(uint256 chainId, address g, uint256 id, uint8 which) public view {
        vm.assume(chainId != type(uint256).max && id != type(uint256).max);
        Features memory f = _f();
        bytes32 base = c.requestHash(chainId, g, id, f, Verdict.Clean);
        which = which % 10;
        if (which == 0) assertNotEq(base, c.requestHash(chainId + 1, g, id, f, Verdict.Clean));
        if (which == 1) assertNotEq(base, c.requestHash(chainId, address(uint160(g) ^ 1), id, f, Verdict.Clean));
        if (which == 2) assertNotEq(base, c.requestHash(chainId, g, id + 1, f, Verdict.Clean));
        if (which == 3) assertNotEq(base, c.requestHash(chainId, g, id, f, Verdict.Suspicious));
        if (which == 4) f.tokenIndex ^= 1;
        if (which == 5) f.amountBps ^= 1;
        if (which == 6) f.outflow1hBps ^= 1;
        if (which == 7) f.outflow24hBps ^= 1;
        if (which == 8) f.count1h ^= 1;
        if (which == 9) f.newRecipient = !f.newRecipient;
        if (which >= 4) assertNotEq(base, c.requestHash(chainId, g, id, f, Verdict.Clean));
    }

    function test_templateHashMatters() public {
        StubCodec other = new StubCodec(keccak256("u"));
        assertNotEq(
            c.requestHash(1, address(1), 1, _f(), Verdict.Clean),
            other.requestHash(1, address(1), 1, _f(), Verdict.Clean)
        );
    }
}
