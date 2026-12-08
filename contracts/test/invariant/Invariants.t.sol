// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Fixture} from "../utils/Fixture.sol";
import {Handler} from "./Handler.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {Status, Verdict} from "../../src/gate/SekishoTypes.sol";

/// @notice Safety properties S1 to S6 (SPEC § 2.2) under random sequences of bridge, gate, council,
/// configuration and verifier actions.
contract InvariantsTest is Fixture {
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(gate, config, bridge, weth, usdc, council, operator);
        // Start with funds so the fast path and the cap are both reachable.
        handler.deposit(0, 100 ether);
        handler.deposit(1, 100 ether);

        bytes4[] memory selectors = new bytes4[](17);
        selectors[0] = Handler.deposit.selector;
        selectors[1] = Handler.donate.selector;
        selectors[2] = Handler.finaliseWithdrawal.selector;
        selectors[3] = Handler.finaliseWithdrawal.selector; // weighted: more withdrawals
        selectors[4] = Handler.submitValid.selector;
        selectors[5] = Handler.submitValid.selector; // weighted: more verdicts
        selectors[6] = Handler.submitForged.selector;
        selectors[7] = Handler.escalate.selector;
        selectors[8] = Handler.finalize.selector;
        selectors[9] = Handler.cancel.selector;
        selectors[10] = Handler.releaseEarly.selector;
        selectors[11] = Handler.strangerCouncilAction.selector;
        selectors[12] = Handler.warpShort.selector;
        selectors[13] = Handler.warpLong.selector;
        selectors[14] = Handler.proposeConfig.selector;
        selectors[15] = Handler.applyConfig.selector;
        selectors[16] = Handler.warpShort.selector; // weighted: most steps stay within GRACE
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @notice No handler-side check failed (S1, S2, S3, S6 are also checked at each call).
    function invariant_noViolations() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// @notice S1. Released only through a legitimate path, and the bridge paid exactly those.
    function invariant_S1_releaseOnlyThroughLegitimatePaths() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            bool released = gate.statusOf(id) == Status.Released;
            assertEq(released, handler.releasePath(id) != 0, "release without a legitimate path");
            (,,, bool paid) = bridge.withdrawals(id);
            assertEq(paid, released, "paid iff released");
        }
        for (uint256 t; t < 2; ++t) {
            address token = address(handler.tokenAt(t));
            assertEq(bridge.totalPaidOut(token), handler.ghostPaid(token), "paid out differs from releases");
        }
    }

    /// @notice S2. Every SUSPICIOUS verdict set unlockAt >= verdict time + LOCK.
    function invariant_S2_suspiciousLocksForLock() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
            if (w.verdict == Verdict.Suspicious) {
                assertGe(w.unlockAt, handler.verdictAt(id) + LOCK, "S2");
            }
        }
    }

    /// @notice S3. At most one verdict per withdrawal, and only within GRACE.
    function invariant_S3_oneVerdictWithinGrace() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
            uint256 accepted = handler.acceptedVerdicts(id);
            assertLe(accepted, 1, "S3: more than one verdict");
            assertEq(accepted == 1, w.verdict != Verdict.None, "S3: stored verdict without acceptance");
            if (accepted == 1) assertLe(handler.verdictAt(id), uint256(w.queuedAt) + GRACE, "S3: after GRACE");
        }
    }

    /// @notice S4. Total paid out per token never exceeds total deposited; balances add up.
    function invariant_S4_paidOutAtMostDeposited() public view {
        for (uint256 t; t < 2; ++t) {
            MockToken token = handler.tokenAt(t);
            address a = address(token);
            uint256 deposited = bridge.totalDeposited(a);
            uint256 paid = bridge.totalPaidOut(a);
            assertLe(paid, deposited, "S4");
            // setUp deposits go through the handler, so the ghost counts every deposit.
            assertEq(deposited, handler.ghostDeposited(a), "deposits");
            assertEq(token.balanceOf(address(bridge)), deposited - paid + handler.ghostDonated(a), "balance");
        }
    }

    /// @notice S5. A config change never alters a queued withdrawal's epoch, features, claim or verifier.
    function invariant_S5_configChangesDoNotAffectQueued() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
            assertEq(w.configEpoch, handler.epochAtQueue(id), "S5: epoch");
            assertEq(keccak256(abi.encode(w.features)), handler.featuresHash(id), "S5: features");
            assertEq(gate.claimDigestOf(id, Verdict.Clean), handler.digestClean(id), "S5: CLEAN claim");
            assertEq(gate.claimDigestOf(id, Verdict.Suspicious), handler.digestSuspicious(id), "S5: SUSP claim");
            assertEq(address(config.epoch(w.configEpoch).verifier), handler.verifierAtQueue(id), "S5: verifier");
        }
    }

    /// @notice S6. The gate's fast-path window matches an independent model, which the handler checked
    /// against the cap at every fast release.
    function invariant_S6_fastPathWithinCap() public view {
        for (uint256 t; t < 2; ++t) {
            address token = address(handler.tokenAt(t));
            assertEq(gate.fastOutflow24h(token), handler.ghostFastOutflow24h(token), "S6: window model");
        }
    }
}
