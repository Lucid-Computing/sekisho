// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Fixture} from "../utils/Fixture.sol";
import {SekishoGate, ISekishoBridge} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {Features, Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {MutableCodec} from "../utils/MutableCodec.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {MockToken} from "../../src/test/MockToken.sol";

contract SekishoGateTest is Fixture {
    function setUp() public override {
        super.setUp();
        // Start each test at the beginning of a clock hour, so bucket arithmetic is easy to read.
        vm.warp((block.timestamp / 3600) * 3600);
    }

    // ------------------------------------------------------------ constructor

    function test_constructorImmutables() public view {
        assertEq(address(gate.bridge()), address(bridge));
        assertEq(address(gate.config()), address(config));
        assertEq(gate.council(), council);
        assertEq(gate.LOCK(), LOCK);
        assertEq(gate.GRACE(), GRACE);
        assertEq(gate.FAST_CAP_BPS(), CAP_BPS);
        assertEq(gate.CLAIM_TAG(), keccak256("sekisho.claim.v1"));
        assertEq(gate.withdrawalCount(), 0);
    }

    function test_constructorChecks() public {
        vm.expectRevert(SekishoGate.ZeroAddress.selector);
        new SekishoGate(address(0), config, LOCK, GRACE, CAP_BPS);
        vm.expectRevert(SekishoGate.ZeroAddress.selector);
        new SekishoGate(address(bridge), SekishoConfig(address(0)), LOCK, GRACE, CAP_BPS);
        vm.expectRevert(SekishoGate.ZeroParameter.selector);
        new SekishoGate(address(bridge), config, 0, GRACE, CAP_BPS);
        vm.expectRevert(SekishoGate.ZeroParameter.selector);
        new SekishoGate(address(bridge), config, LOCK, 0, CAP_BPS);
        vm.expectRevert(SekishoGate.ZeroParameter.selector);
        new SekishoGate(address(bridge), config, LOCK, GRACE, 0);
        vm.expectRevert(SekishoGate.ParameterTooLarge.selector);
        new SekishoGate(address(bridge), config, LOCK, GRACE, 10_001);
        vm.expectRevert(SekishoGate.ParameterTooLarge.selector);
        new SekishoGate(address(bridge), config, 3651 days, GRACE, CAP_BPS);
        // The bridge points to the existing gate, not to a new one.
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.BridgeMismatch.selector, address(gate)));
        new SekishoGate(address(bridge), config, LOCK, GRACE, CAP_BPS);
    }

    /// @dev LOCK <= GRACE would let a `cap` lock expire in the block it is set: the review case was LOCK 1 hour,
    /// GRACE 2 hours, a CLEAN verdict at queuedAt + 1 hour on a withdrawal 10 times the cap, then `finalize`
    /// in the same block.
    function test_constructorRefusesLockNotAboveGrace() public {
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.LockNotAboveGrace.selector, 1 hours, 2 hours));
        new SekishoGate(address(bridge), config, 1 hours, 2 hours, CAP_BPS);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.LockNotAboveGrace.selector, 1 hours, 1 hours));
        new SekishoGate(address(bridge), config, 1 hours, 1 hours, CAP_BPS);
    }

    function testFuzz_constructorRefusesLockNotAboveGrace(uint64 lock, uint64 grace) public {
        grace = uint64(bound(grace, 1, MAX_TEST_DURATION));
        lock = uint64(bound(lock, 1, grace));
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.LockNotAboveGrace.selector, lock, grace));
        new SekishoGate(address(bridge), config, lock, grace, CAP_BPS);
    }

    uint64 internal constant MAX_TEST_DURATION = 30 days;

    /// @dev With any accepted LOCK and GRACE, a `cap` lock is never final in the block it is set, and neither
    /// slow-path lock can be finalised while a verdict could still be submitted.
    function testFuzz_slowPathLocksOutlastGrace(uint64 lock, uint64 grace, uint64 verdictDelay) public {
        grace = uint64(bound(grace, 1, MAX_TEST_DURATION));
        lock = uint64(bound(lock, uint256(grace) + 1, 2 * MAX_TEST_DURATION));
        verdictDelay = uint64(bound(verdictDelay, 0, grace));
        Stack memory s = deployStack(_epoch(codec, verifier), lock, grace);
        _deposit(s.bridge, weth, 100 ether);

        // Over the cap: 50 ether is 10 times 5% of 100 ether.
        uint256 overCap = _queue(s.bridge, weth, 50 ether, alice);
        uint256 timedOut = _queue(s.bridge, weth, 1 ether, bob);
        uint64 queuedAt = uint64(block.timestamp);
        vm.warp(block.timestamp + verdictDelay);
        verifier.setExpected(s.gate.claimDigestOf(overCap, Verdict.Clean));
        s.gate.submitVerdict(overCap, Verdict.Clean, "");
        SekishoGate.Withdrawal memory w = s.gate.getWithdrawal(overCap);
        assertEq(uint8(w.status), uint8(Status.Locked));
        assertGt(w.unlockAt, block.timestamp, "cap lock final in the block it is set");
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.StillLocked.selector, overCap, w.unlockAt));
        s.gate.finalize(overCap);

        vm.warp(uint256(queuedAt) + grace + 1);
        s.gate.escalate(timedOut);
        assertGt(s.gate.getWithdrawal(timedOut).unlockAt, uint256(queuedAt) + grace, "timeout lock inside GRACE");
        assertGt(w.unlockAt, uint256(queuedAt) + grace, "cap lock inside GRACE");
        assertEq(weth.balanceOf(alice), 0);
    }

    /// @dev A registered token the epoch-0 codec cannot name would queue but never get a verdict. PromptCodec
    /// names two tokens, so a third registered token is refused at deployment.
    function test_constructorRefusesTokenTheCodecCannotEncode() public {
        PromptCodec real = new PromptCodec();
        MockToken dai = new MockToken("Mock Dai", "mDAI", 18);
        address[] memory three = new address[](3);
        three[0] = address(weth);
        three[1] = address(usdc);
        three[2] = address(dai);
        SekishoConfig c = new SekishoConfig(council, CONFIG_DELAY, _epoch(real, verifier));
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        MockRollupBridge b = new MockRollupBridge(operator, predicted, three);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.CodecCannotEncodeToken.selector, uint16(2)));
        new SekishoGate(address(b), c, LOCK, GRACE, CAP_BPS);

        // Positive control: the same codec with the two tokens it names deploys, and both encode.
        Stack memory s = deployStack(_epoch(real, verifier));
        assertEq(s.bridge.tokenCount(), 2);
    }

    // ------------------------------------------------------------ queue and features

    function test_queueOnlyBridge() public {
        vm.expectRevert(SekishoGate.NotBridge.selector);
        gate.queue(address(weth), 1, alice);
        vm.prank(operator);
        vm.expectRevert(SekishoGate.NotBridge.selector);
        gate.queue(address(weth), 1, alice);
    }

    function test_queueStoresWithdrawalAndEmits() public {
        _deposit(weth, 1000 ether);
        Features memory f = Features(0, 250, 250, 250, 1, true);
        vm.expectEmit(address(gate));
        emit SekishoGate.Queued(1, address(weth), 25 ether, alice, 0, f);
        uint256 id = _queue(weth, 25 ether, alice);
        SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
        assertEq(w.token, address(weth));
        assertEq(w.amount, 25 ether);
        assertEq(w.recipient, alice);
        assertEq(w.queuedAt, block.timestamp);
        assertEq(w.unlockAt, 0);
        assertEq(w.configEpoch, 0);
        assertEq(uint8(w.status), uint8(Status.Pending));
        assertEq(uint8(w.verdict), uint8(Verdict.None));
        _assertFeatures(gate.featuresOf(id), f);
        assertEq(gate.withdrawalCount(), 1);
    }

    function test_features() public {
        _deposit(weth, 1000 ether);
        _deposit(usdc, 1_000_000e6);
        _assertFeatures(gate.featuresOf(_queue(weth, 10 ether, alice)), Features(0, 100, 100, 100, 1, true));
        _assertFeatures(gate.featuresOf(_queue(weth, 20 ether, alice)), Features(0, 200, 300, 300, 2, false));
        // count1h is across tokens; outflows are per token.
        _assertFeatures(gate.featuresOf(_queue(usdc, 5000e6, bob)), Features(1, 50, 50, 50, 3, true));
        vm.warp(block.timestamp + 1 hours);
        _assertFeatures(gate.featuresOf(_queue(weth, 5 ether, bob)), Features(0, 50, 50, 350, 1, false));
        assertTrue(gate.seenRecipient(alice));
        assertFalse(gate.seenRecipient(user));
    }

    function test_featuresZeroBalanceClamp() public {
        Features memory f = gate.featuresOf(_queue(weth, 1, alice));
        assertEq(f.amountBps, 99_999);
        assertEq(f.outflow1hBps, 99_999);
        assertEq(f.outflow24hBps, 99_999);
    }

    function test_featuresOver100PercentClamp() public {
        _deposit(weth, 1 ether);
        Features memory f = gate.featuresOf(_queue(weth, 5 ether, alice)); // 500%: 50_000 bps, not clamped
        assertEq(f.amountBps, 50_000);
        f = gate.featuresOf(_queue(weth, 50 ether, alice)); // 5000%
        assertEq(f.amountBps, 99_999);
        assertEq(f.outflow1hBps, 99_999);
        assertEq(f.outflow24hBps, 99_999);
        // Just under the clamp: 9.9999 times the balance is 99_999 bps exactly.
        _deposit(usdc, 10_000);
        f = gate.featuresOf(_queue(usdc, 99_999, alice));
        assertEq(f.amountBps, 99_999);
        f = gate.featuresOf(_queue(usdc, 99_998, bob));
        assertEq(f.amountBps, 99_998);
    }

    function test_featuresHugeAmountNoOverflow() public {
        _deposit(weth, 1 ether);
        Features memory f = gate.featuresOf(_queue(weth, type(uint256).max, alice));
        assertEq(f.amountBps, 99_999);
        assertEq(f.outflow24hBps, 99_999);
        // Buckets saturate; later withdrawals still queue.
        f = gate.featuresOf(_queue(weth, type(uint256).max, alice));
        assertEq(f.outflow1hBps, 99_999);
        vm.warp(block.timestamp + 1 hours);
        f = gate.featuresOf(_queue(weth, 1 ether, bob));
        assertEq(f.amountBps, 10_000);
        assertEq(f.outflow1hBps, 10_000);
        assertEq(f.outflow24hBps, 99_999);
    }

    function test_staleBucketReset() public {
        _deposit(weth, 1000 ether);
        _queue(weth, 10 ether, alice); // hour h: 100 bps
        vm.warp(block.timestamp + 1 hours);
        Features memory f = gate.featuresOf(_queue(weth, 1 ether, alice)); // hour h+1
        assertEq(f.outflow1hBps, 10);
        assertEq(f.outflow24hBps, 110);
        assertEq(f.count1h, 1);

        // Hour h+24 reuses hour h's bucket index: the stale amount is dropped, not added.
        vm.warp(block.timestamp + 23 hours);
        f = gate.featuresOf(_queue(weth, 2 ether, alice));
        assertEq(f.outflow1hBps, 20);
        assertEq(f.outflow24hBps, 30); // h+1 (10 bps) is still in the window
        assertEq(gate.outflow24h(address(weth)), 3 ether);

        // Hour h+48: everything earlier is stale.
        vm.warp(block.timestamp + 24 hours);
        f = gate.featuresOf(_queue(weth, 4 ether, alice));
        assertEq(f.outflow1hBps, 40);
        assertEq(f.outflow24hBps, 40);
        assertEq(f.count1h, 1);
    }

    function test_count1hResetsEachHour() public {
        _deposit(weth, 1000 ether);
        _queue(weth, 1 ether, alice);
        _queue(weth, 1 ether, alice);
        vm.warp(block.timestamp + 3599);
        assertEq(gate.featuresOf(_queue(weth, 1 ether, alice)).count1h, 3);
        vm.warp(block.timestamp + 1);
        assertEq(gate.featuresOf(_queue(weth, 1 ether, alice)).count1h, 1);
    }

    function test_count1hClamp() public {
        _deposit(weth, 1000 ether);
        uint64 hourId = uint64(block.timestamp / 3600);
        // Slot 5 is `_count` (forge inspect SekishoGate storageLayout): hourId in bytes 0-7, count in 8-9.
        bytes32 slot = bytes32(uint256(5));
        vm.store(address(gate), slot, bytes32(uint256(hourId) | (uint256(9_998) << 64)));
        assertEq(gate.featuresOf(_queue(weth, 1 ether, alice)).count1h, 9_999);
        assertEq(gate.featuresOf(_queue(weth, 1 ether, alice)).count1h, 9_999);
    }

    function test_queueUnknownTokenViaGateReverts() public {
        vm.prank(address(bridge));
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.UnknownToken.selector, address(1)));
        gate.queue(address(1), 1, alice);
    }

    function test_configEpochSnapshot() public {
        _deposit(weth, 1000 ether);
        uint256 id0 = _queue(weth, 1 ether, alice);
        _applyNewEpoch(keccak256("model2"), new MockVerifier());
        uint256 id1 = _queue(weth, 1 ether, alice);
        assertEq(gate.getWithdrawal(id0).configEpoch, 0);
        assertEq(gate.getWithdrawal(id1).configEpoch, 1);
    }

    // ------------------------------------------------------------ submitVerdict

    function test_verdictNoneRejected() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        verifier.setMode(MockVerifier.Mode.AcceptAll);
        vm.expectRevert(SekishoGate.InvalidVerdict.selector);
        gate.submitVerdict(id, Verdict.None, "");
        vm.expectRevert(SekishoGate.InvalidVerdict.selector);
        gate.claimDigestOf(id, Verdict.None);
    }

    function test_verdictUnknownWithdrawal() public {
        verifier.setMode(MockVerifier.Mode.AcceptAll);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, uint256(5), Status.None));
        gate.submitVerdict(5, Verdict.Clean, "");
    }

    function test_cleanReleasesNow() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 10 ether, alice);
        bytes32 d = gate.claimDigestOf(id, Verdict.Clean);
        verifier.setExpected(d);
        vm.expectEmit(address(gate));
        emit SekishoGate.Verdict(id, Verdict.Clean, bytes32("mock"), d);
        vm.expectEmit(address(gate));
        emit SekishoGate.Released(id, bytes32("fast"));
        vm.prank(makeAddr("anyone")); // permissionless
        gate.submitVerdict(id, Verdict.Clean, hex"01");
        assertEq(uint8(_status(id)), uint8(Status.Released));
        assertEq(uint8(gate.getWithdrawal(id).verdict), uint8(Verdict.Clean));
        assertEq(weth.balanceOf(alice), 10 ether);
        assertEq(gate.fastOutflow24h(address(weth)), 10 ether);
    }

    function test_suspiciousLocksFromVerdictTime() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 10 ether, alice);
        vm.warp(block.timestamp + 30 minutes);
        bytes32 d = gate.claimDigestOf(id, Verdict.Suspicious);
        verifier.setExpected(d);
        uint64 unlockAt = uint64(block.timestamp) + LOCK;
        vm.expectEmit(address(gate));
        emit SekishoGate.Verdict(id, Verdict.Suspicious, bytes32("mock"), d);
        vm.expectEmit(address(gate));
        emit SekishoGate.Locked(id, unlockAt, bytes32("suspicious"));
        gate.submitVerdict(id, Verdict.Suspicious, "");
        SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
        assertEq(uint8(w.status), uint8(Status.Locked));
        assertEq(w.unlockAt, unlockAt);
        assertEq(uint8(w.verdict), uint8(Verdict.Suspicious));
        assertEq(weth.balanceOf(alice), 0);
    }

    function test_verdictAtGraceEdge() public {
        _deposit(weth, 1000 ether);
        uint256 a = _queue(weth, 1 ether, alice);
        uint256 b = _queue(weth, 1 ether, bob);
        vm.warp(block.timestamp + GRACE); // now == queuedAt + GRACE: accepted
        _submitValid(a, Verdict.Clean);
        assertEq(uint8(_status(a)), uint8(Status.Released));
        vm.warp(block.timestamp + 1); // one second later: refused
        bytes32 d = gate.claimDigestOf(b, Verdict.Clean);
        verifier.setExpected(d);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.GraceExpired.selector, b));
        gate.submitVerdict(b, Verdict.Clean, "");
    }

    function test_rejectedProofLeavesStateUnchanged() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        bytes32 d = gate.claimDigestOf(id, Verdict.Clean);

        // verify returns false (default mode)
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, id, d));
        gate.submitVerdict(id, Verdict.Clean, "");
        // verify reverts
        verifier.setMode(MockVerifier.Mode.Revert);
        vm.expectRevert(MockVerifier.MockRevert.selector);
        gate.submitVerdict(id, Verdict.Clean, "");
        // proof of another claim
        verifier.setExpected(bytes32(uint256(d) ^ 1));
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.ProofRejected.selector, id, d));
        gate.submitVerdict(id, Verdict.Clean, "");

        SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
        assertEq(uint8(w.status), uint8(Status.Pending));
        assertEq(uint8(w.verdict), uint8(Verdict.None));
        assertEq(w.unlockAt, 0);
        // The real proof still works afterwards.
        _submitValid(id, Verdict.Clean);
        assertEq(uint8(_status(id)), uint8(Status.Released));
    }

    function test_oneVerdictOnly() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        _submitValid(id, Verdict.Suspicious);
        verifier.setMode(MockVerifier.Mode.AcceptAll);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Locked));
        gate.submitVerdict(id, Verdict.Clean, "");
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Locked));
        gate.submitVerdict(id, Verdict.Suspicious, "");

        uint256 id2 = _queue(weth, 1 ether, alice);
        gate.submitVerdict(id2, Verdict.Clean, "");
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id2, Status.Released));
        gate.submitVerdict(id2, Verdict.Clean, "");

        uint256 id3 = _queue(weth, 1 ether, alice);
        vm.prank(council);
        gate.cancel(id3);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id3, Status.Cancelled));
        gate.submitVerdict(id3, Verdict.Clean, "");
    }

    function test_verdictWhenBridgeShortRevertsWholly() public {
        // Tokens sent to the bridge without a deposit count in its balance but not in its deposits.
        weth.mint(address(bridge), 1 ether);
        uint256 id = _queue(weth, 0.04 ether, alice); // within the cap of 5% of 1 ether
        verifier.setMode(MockVerifier.Mode.AcceptAll);
        vm.expectRevert(abi.encodeWithSelector(MockRollupBridge.InsufficientFunds.selector, id));
        gate.submitVerdict(id, Verdict.Clean, "");
        assertEq(uint8(_status(id)), uint8(Status.Pending));
        assertEq(gate.fastOutflow24h(address(weth)), 0);
    }

    function test_verdictRechecksTemplateHash() public {
        MutableCodec m = new MutableCodec(keccak256("m"));
        _proposeAndApply(_epoch(m, verifier));
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        m.setReported(keccak256("changed"));
        verifier.setMode(MockVerifier.Mode.AcceptAll);
        vm.expectRevert(
            abi.encodeWithSelector(SekishoGate.TemplateMismatch.selector, keccak256("m"), keccak256("changed"))
        );
        gate.submitVerdict(id, Verdict.Clean, "");
    }

    // ------------------------------------------------------------ fast-path cap

    function test_capExactBoundaryReleases() public {
        _deposit(weth, 100 ether);
        uint256 id = _queue(weth, 5 ether, alice); // 5 * 10_000 == 100 * 500
        _submitValid(id, Verdict.Clean);
        assertEq(uint8(_status(id)), uint8(Status.Released));
    }

    function test_cleanOverCapLocksWithReasonCap() public {
        _deposit(weth, 100 ether);
        uint256 id = _queue(weth, 5 ether + 1, alice);
        uint64 queuedAt = uint64(block.timestamp);
        vm.warp(block.timestamp + 10 minutes);
        bytes32 d = gate.claimDigestOf(id, Verdict.Clean);
        verifier.setExpected(d);
        vm.expectEmit(address(gate));
        emit SekishoGate.Verdict(id, Verdict.Clean, bytes32("mock"), d);
        vm.expectEmit(address(gate));
        emit SekishoGate.Locked(id, queuedAt + LOCK, bytes32("cap"));
        gate.submitVerdict(id, Verdict.Clean, "");
        SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
        assertEq(uint8(w.status), uint8(Status.Locked));
        assertEq(uint8(w.verdict), uint8(Verdict.Clean));
        assertEq(w.unlockAt, queuedAt + LOCK);
        assertEq(gate.fastOutflow24h(address(weth)), 0);
        assertEq(weth.balanceOf(alice), 0);
        // It takes the slow path.
        vm.warp(queuedAt + LOCK);
        gate.finalize(id);
        assertEq(weth.balanceOf(alice), 5 ether + 1);
    }

    function test_splitDrainStopsAtCap() public {
        uint256 initial = 100 ether;
        _deposit(weth, initial);
        uint256 released;
        uint256 lockedAt;
        for (uint256 i; i < 40; ++i) {
            uint256 id = _queue(weth, 0.5 ether, makeAddr(string(abi.encode(i))));
            _submitValid(id, Verdict.Clean);
            if (_status(id) == Status.Released) {
                released += 0.5 ether;
            } else {
                assertEq(uint8(_status(id)), uint8(Status.Locked));
                lockedAt = i;
                break;
            }
        }
        // 4.5 ether released; the 10th (5 ether total vs 5% of 95.5 ether = 4.775 ether) is locked.
        assertEq(released, 4.5 ether);
        assertEq(lockedAt, 9);
        assertLe(released * 10_000, initial * CAP_BPS);
        // Every later CLEAN in the window also locks.
        uint256 next = _queue(weth, 0.1 ether, alice);
        _submitValid(next, Verdict.Clean);
        assertEq(uint8(_status(next)), uint8(Status.Released)); // 4.6 <= 5% of 95.5
        next = _queue(weth, 0.2 ether, alice);
        _submitValid(next, Verdict.Clean);
        assertEq(uint8(_status(next)), uint8(Status.Locked)); // 4.8 > 4.77
    }

    function test_capFreesAfter24ClockHours() public {
        _deposit(weth, 100 ether);
        vm.warp(block.timestamp + 30 minutes); // mid-hour h
        uint256 a = _queue(weth, 4 ether, alice);
        _submitValid(a, Verdict.Clean);
        assertEq(uint8(_status(a)), uint8(Status.Released));

        // Hour h+23, last second: hour h is still in the window. 4 + 1 > 5% of 96.
        vm.warp((block.timestamp / 3600) * 3600 + 24 hours - 1);
        uint256 b = _queue(weth, 1 ether, alice);
        _submitValid(b, Verdict.Clean);
        assertEq(uint8(_status(b)), uint8(Status.Locked));

        // Hour h+24: hour h has left the window.
        vm.warp(block.timestamp + 1);
        assertEq(gate.fastOutflow24h(address(weth)), 0);
        uint256 c = _queue(weth, 1 ether, alice);
        _submitValid(c, Verdict.Clean);
        assertEq(uint8(_status(c)), uint8(Status.Released));
    }

    function test_capIsPerToken() public {
        _deposit(weth, 100 ether);
        _deposit(usdc, 100e6);
        uint256 a = _queue(weth, 5 ether, alice);
        _submitValid(a, Verdict.Clean);
        uint256 b = _queue(usdc, 5e6, alice);
        _submitValid(b, Verdict.Clean);
        assertEq(uint8(_status(a)), uint8(Status.Released));
        assertEq(uint8(_status(b)), uint8(Status.Released));
    }

    // ------------------------------------------------------------ escalate, finalize

    function test_escalate() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        uint64 queuedAt = uint64(block.timestamp);
        vm.warp(queuedAt + GRACE);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.GraceNotExpired.selector, id));
        gate.escalate(id);
        vm.warp(queuedAt + GRACE + 1);
        vm.expectEmit(address(gate));
        emit SekishoGate.Locked(id, queuedAt + LOCK, bytes32("timeout"));
        vm.prank(makeAddr("keeper"));
        gate.escalate(id);
        assertEq(uint8(_status(id)), uint8(Status.Locked));
        assertEq(gate.getWithdrawal(id).unlockAt, queuedAt + LOCK);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Locked));
        gate.escalate(id);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, uint256(99), Status.None));
        gate.escalate(99);
    }

    function test_finalize() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Pending));
        gate.finalize(id);
        _submitValid(id, Verdict.Suspicious);
        uint64 unlockAt = gate.getWithdrawal(id).unlockAt;
        vm.warp(unlockAt - 1);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.StillLocked.selector, id, unlockAt));
        gate.finalize(id);
        vm.warp(unlockAt);
        vm.expectEmit(address(gate));
        emit SekishoGate.Released(id, bytes32("timelock"));
        vm.prank(makeAddr("anyone"));
        gate.finalize(id);
        assertEq(weth.balanceOf(alice), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Released));
        gate.finalize(id);
    }

    // ------------------------------------------------------------ council

    function test_cancelPendingAndLocked() public {
        _deposit(weth, 1000 ether);
        uint256 a = _queue(weth, 1 ether, alice);
        uint256 b = _queue(weth, 1 ether, alice);
        _submitValid(b, Verdict.Suspicious);

        vm.expectRevert(SekishoGate.NotCouncil.selector);
        gate.cancel(a);

        vm.expectEmit(address(gate));
        emit SekishoGate.Cancelled(a);
        vm.prank(council);
        gate.cancel(a);
        vm.prank(council);
        gate.cancel(b);
        assertEq(uint8(_status(a)), uint8(Status.Cancelled));
        assertEq(uint8(_status(b)), uint8(Status.Cancelled));
        assertEq(weth.balanceOf(address(bridge)), 1000 ether); // funds stay

        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, a, Status.Cancelled));
        gate.cancel(a);
        // A cancelled withdrawal cannot be escalated, finalized or released.
        vm.warp(block.timestamp + LOCK + GRACE + 1);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, b, Status.Cancelled));
        gate.finalize(b);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, a, Status.Cancelled));
        gate.escalate(a);
        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, b, Status.Cancelled));
        gate.releaseEarly(b);
    }

    function test_cancelNotFromReleasedOrNone() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        _submitValid(id, Verdict.Clean);
        vm.startPrank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Released));
        gate.cancel(id);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, uint256(42), Status.None));
        gate.cancel(42);
        vm.stopPrank();
    }

    function test_releaseEarly() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Pending));
        gate.releaseEarly(id);
        _submitValid(id, Verdict.Suspicious);
        vm.expectRevert(SekishoGate.NotCouncil.selector);
        gate.releaseEarly(id);
        vm.expectEmit(address(gate));
        emit SekishoGate.Released(id, bytes32("council"));
        vm.prank(council);
        gate.releaseEarly(id);
        assertEq(weth.balanceOf(alice), 1 ether);
        vm.prank(council);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.WrongStatus.selector, id, Status.Released));
        gate.releaseEarly(id);
    }

    // ------------------------------------------------------------ views

    function test_requestViewsAndDigestFormula() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 3 ether, alice);
        Features memory f = gate.featuresOf(id);
        (uint32[] memory expectTokens,,) = codec.requestTokens(block.chainid, address(gate), id, f, Verdict.Clean);
        uint32[] memory tokens = gate.requestOf(id, Verdict.Clean);
        assertEq(tokens.length, 1024);
        for (uint256 i; i < tokens.length; ++i) {
            assertEq(tokens[i], expectTokens[i]);
        }
        bytes32 rh = codec.requestHash(block.chainid, address(gate), id, f, Verdict.Clean);
        assertEq(gate.requestHashOf(id, Verdict.Clean), rh);
        assertEq(gate.claimDigestOf(id, Verdict.Clean), _digest(MODEL_ID, CONFIG_HASH, rh, 1));
        assertEq(
            gate.claimDigestOf(id, Verdict.Clean),
            keccak256(abi.encode(keccak256("sekisho.claim.v1"), MODEL_ID, CONFIG_HASH, rh, uint8(1)))
        );
    }

    function test_viewsUnknownWithdrawal() public {
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.UnknownWithdrawal.selector, uint256(1)));
        gate.claimDigestOf(1, Verdict.Clean);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.UnknownWithdrawal.selector, uint256(1)));
        gate.requestOf(1, Verdict.Clean);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.UnknownWithdrawal.selector, uint256(1)));
        gate.requestHashOf(1, Verdict.Clean);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.UnknownWithdrawal.selector, uint256(1)));
        gate.getWithdrawal(1);
        vm.expectRevert(abi.encodeWithSelector(SekishoGate.UnknownWithdrawal.selector, uint256(1)));
        gate.featuresOf(1);
        assertEq(uint8(gate.statusOf(1)), uint8(Status.None));
    }

    // ------------------------------------------------------------ gas (also recorded in .gas-snapshot)

    function test_gas_queue() public {
        _deposit(weth, 1000 ether);
        _queue(weth, 1 ether, alice); // warm the shared slots like a busy bridge
        vm.prank(operator);
        bridge.finaliseWithdrawal(address(weth), 1 ether, bob, bytes32("l2"));
    }

    function test_gas_submitVerdictClean() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        verifier.setExpected(gate.claimDigestOf(id, Verdict.Clean));
        gate.submitVerdict(id, Verdict.Clean, "");
    }

    function test_gas_submitVerdictSuspicious() public {
        _deposit(weth, 1000 ether);
        uint256 id = _queue(weth, 1 ether, alice);
        verifier.setExpected(gate.claimDigestOf(id, Verdict.Suspicious));
        gate.submitVerdict(id, Verdict.Suspicious, "");
    }

    // ------------------------------------------------------------ helpers

    function _assertFeatures(Features memory a, Features memory b) internal pure {
        assertEq(a.tokenIndex, b.tokenIndex, "tokenIndex");
        assertEq(a.amountBps, b.amountBps, "amountBps");
        assertEq(a.outflow1hBps, b.outflow1hBps, "outflow1hBps");
        assertEq(a.outflow24hBps, b.outflow24hBps, "outflow24hBps");
        assertEq(a.count1h, b.count1h, "count1h");
        assertEq(a.newRecipient, b.newRecipient, "newRecipient");
    }

    function _proposeAndApply(ConfigEpoch memory e) internal {
        vm.prank(council);
        config.proposeConfig(e);
        vm.warp(block.timestamp + CONFIG_DELAY);
        config.applyConfig();
    }

    function _applyNewEpoch(bytes32 modelId, MockVerifier v) internal {
        ConfigEpoch memory e = _epoch(codec, v);
        e.modelId = modelId;
        _proposeAndApply(e);
    }
}
