// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {MockToken} from "../../src/test/MockToken.sol";
import {MockRollupBridge} from "../../src/bridge/MockRollupBridge.sol";
import {SekishoGate} from "../../src/gate/SekishoGate.sol";
import {SekishoConfig, ConfigEpoch} from "../../src/gate/SekishoConfig.sol";
import {MockVerifier} from "../../src/verifier/MockVerifier.sol";
import {Features, Status, Verdict} from "../../src/gate/SekishoTypes.sol";
import {StubCodec} from "../utils/StubCodec.sol";

/// @notice Drives the bridge, the gate, the council and the mock verifiers, and keeps ghost state that the
/// invariants compare against. A handler cannot fail a run by asserting (reverts are ignored), so it counts
/// violations instead, and the invariants require zero.
contract Handler is CommonBase, StdCheats, StdUtils {
    SekishoGate public immutable gate;
    SekishoConfig public immutable config;
    MockRollupBridge public immutable bridge;
    address public immutable council;
    address public immutable operator;
    address internal immutable user = address(0xD0D0);
    MockToken[2] internal tokens;
    address[4] internal recipients = [address(0xA1), address(0xA2), address(0xA3), address(0xA4)];

    uint64 internal immutable LOCK;
    uint64 internal immutable GRACE;
    uint16 internal immutable CAP;

    // ---------------------------------------------------------------- ghosts
    uint256[] public ids;
    mapping(uint256 id => bytes32) public releasePath; // set only on a legitimate release
    mapping(uint256 id => uint256) public acceptedVerdicts;
    mapping(uint256 id => uint256) public verdictAt;
    mapping(uint256 id => bytes32) public digestClean;
    mapping(uint256 id => bytes32) public digestSuspicious;
    mapping(uint256 id => address) public verifierAtQueue;
    mapping(uint256 id => uint64) public epochAtQueue;
    mapping(uint256 id => bytes32) public featuresHash;
    mapping(address token => uint256) public ghostPaid;
    mapping(address token => uint256) public ghostDeposited;
    mapping(address token => uint256) public ghostDonated;

    struct FastRelease {
        address token;
        uint256 amount;
        uint64 hourId;
    }

    FastRelease[] internal _fast;

    uint256 public violations;
    string public lastViolation;

    // Call counters, to see that each path is exercised.
    uint256 public nFinalise;
    uint256 public nFastRelease;
    uint256 public nCapLock;
    uint256 public nSuspicious;
    uint256 public nEscalate;
    uint256 public nFinalize;
    uint256 public nCancel;
    uint256 public nReleaseEarly;
    uint256 public nForgedRefused;
    uint256 public nConfigApplied;

    constructor(
        SekishoGate gate_,
        SekishoConfig config_,
        MockRollupBridge bridge_,
        MockToken weth,
        MockToken usdc,
        address council_,
        address operator_
    ) {
        gate = gate_;
        config = config_;
        bridge = bridge_;
        tokens[0] = weth;
        tokens[1] = usdc;
        council = council_;
        operator = operator_;
        LOCK = gate_.LOCK();
        GRACE = gate_.GRACE();
        CAP = gate_.FAST_CAP_BPS();
    }

    // ---------------------------------------------------------------- helpers

    function _violation(string memory why) internal {
        ++violations;
        lastViolation = why;
    }

    function _token(uint256 seed) internal view returns (MockToken) {
        return tokens[seed % 2];
    }

    function _pick(uint256 seed) internal view returns (uint256 id, bool ok) {
        if (ids.length == 0) return (0, false);
        return (ids[seed % ids.length], true);
    }

    /// @dev Two times in three, one of the three latest withdrawals (likely still within GRACE); else any.
    function _pickRecent(uint256 seed) internal view returns (uint256 id, bool ok) {
        uint256 n = ids.length;
        if (n == 0) return (0, false);
        if (seed % 3 == 2) return (ids[(seed / 3) % n], true);
        uint256 k = n < 3 ? n : 3;
        return (ids[n - 1 - ((seed / 3) % k)], true);
    }

    function _verdict(uint8 seed) internal pure returns (Verdict) {
        return seed % 2 == 0 ? Verdict.Clean : Verdict.Suspicious;
    }

    function _hourId() internal view returns (uint64) {
        return uint64(block.timestamp / 3600);
    }

    function _verifierOf(uint256 id) internal view returns (MockVerifier) {
        return MockVerifier(address(config.epoch(gate.getWithdrawal(id).configEpoch).verifier));
    }

    function ghostFastOutflow24h(address token) public view returns (uint256 sum) {
        uint64 h = _hourId();
        for (uint256 i; i < _fast.length; ++i) {
            FastRelease memory r = _fast[i];
            if (r.token == token && uint256(r.hourId) + 24 > h) sum += r.amount;
        }
    }

    function idsLength() external view returns (uint256) {
        return ids.length;
    }

    function tokenAt(uint256 i) external view returns (MockToken) {
        return tokens[i];
    }

    function _markReleased(uint256 id, bytes32 path) internal {
        if (releasePath[id] != 0) _violation("released twice");
        releasePath[id] = path;
        SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
        ghostPaid[w.token] += w.amount;
    }

    // ---------------------------------------------------------------- funds

    function deposit(uint256 tSeed, uint256 amount) external {
        MockToken t = _token(tSeed);
        amount = bound(amount, 1 ether, 20 ether);
        t.mint(user, amount);
        vm.startPrank(user);
        t.approve(address(bridge), amount);
        bridge.deposit(address(t), amount, user);
        vm.stopPrank();
        ghostDeposited[address(t)] += amount;
    }

    /// @dev Tokens sent without a deposit: they raise the balance but not the deposits.
    function donate(uint256 tSeed, uint256 amount) external {
        MockToken t = _token(tSeed);
        amount = bound(amount, 1, 5 ether);
        t.mint(address(bridge), amount);
        ghostDonated[address(t)] += amount;
    }

    // ---------------------------------------------------------------- withdrawals

    function finaliseWithdrawal(uint256 tSeed, uint256 amount, uint256 rSeed) external {
        MockToken t = _token(tSeed);
        amount = bound(amount, 1, 30 ether);
        address to = recipients[rSeed % recipients.length];
        vm.prank(operator);
        uint256 id = bridge.finaliseWithdrawal(address(t), amount, to, bytes32(rSeed));
        ids.push(id);
        ++nFinalise;
        SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
        digestClean[id] = gate.claimDigestOf(id, Verdict.Clean);
        digestSuspicious[id] = gate.claimDigestOf(id, Verdict.Suspicious);
        epochAtQueue[id] = w.configEpoch;
        verifierAtQueue[id] = address(config.epoch(w.configEpoch).verifier);
        featuresHash[id] = keccak256(abi.encode(w.features));
        if (w.configEpoch != config.currentEpoch()) _violation("queued under a non-current epoch");
    }

    /// @dev Submit with a valid proof of the gate's own digest. Any id, any time, any status.
    function submitValid(uint256 idSeed, uint8 vSeed) external {
        (uint256 id, bool ok) = _pickRecent(idSeed);
        if (!ok) return;
        Verdict v = _verdict(vSeed);
        SekishoGate.Withdrawal memory before = gate.getWithdrawal(id);
        MockVerifier ver = _verifierOf(id);
        bytes32 d = gate.claimDigestOf(id, v);
        ver.setExpected(d);
        uint256 balBefore = MockToken(before.token).balanceOf(address(bridge));
        uint256 fastBefore = ghostFastOutflow24h(before.token);

        try gate.submitVerdict(id, v, "") {
            // S3: only from Pending, within GRACE, once.
            if (before.status != Status.Pending) _violation("S3: verdict accepted when not Pending");
            if (block.timestamp > uint256(before.queuedAt) + GRACE) _violation("S3: verdict after GRACE");
            if (++acceptedVerdicts[id] > 1) _violation("S3: second verdict");
            verdictAt[id] = block.timestamp;
            SekishoGate.Withdrawal memory w = gate.getWithdrawal(id);
            if (w.verdict != v) _violation("verdict not stored");
            if (v == Verdict.Suspicious) {
                ++nSuspicious;
                if (w.status != Status.Locked) _violation("S2: SUSPICIOUS did not lock");
                if (w.unlockAt < block.timestamp + LOCK) _violation("S2: SUSPICIOUS unlock too early");
            } else if (w.status == Status.Released) {
                ++nFastRelease;
                // S6, against an independent model of the window.
                uint256 out = fastBefore + before.amount;
                if (out * 10_000 > balBefore * CAP) _violation("S6: fast release over the cap");
                _fast.push(FastRelease(before.token, before.amount, _hourId()));
                _markReleased(id, gate.PATH_FAST());
            } else {
                ++nCapLock;
                if (w.status != Status.Locked) _violation("CLEAN neither released nor locked");
                if (w.unlockAt != before.queuedAt + LOCK) _violation("cap lock unlockAt");
                // Over the cap by the independent model too.
                if ((fastBefore + before.amount) * 10_000 <= balBefore * CAP) _violation("S6: locked under cap");
            }
        } catch {
            if (gate.statusOf(id) != before.status) _violation("state changed on a refused verdict");
        }
    }

    /// @dev Submit with a proof of some other claim: it must always be refused.
    function submitForged(uint256 idSeed, uint8 vSeed, bytes32 junk) external {
        (uint256 id, bool ok) = _pick(idSeed);
        if (!ok) return;
        Verdict v = _verdict(vSeed);
        bytes32 d = gate.claimDigestOf(id, v);
        if (junk == d) junk = ~d;
        _verifierOf(id).setExpected(junk);
        Status s = gate.statusOf(id);
        try gate.submitVerdict(id, v, "") {
            _violation("forged proof accepted");
        } catch {
            ++nForgedRefused;
            if (gate.statusOf(id) != s) _violation("state changed on a forged proof");
        }
    }

    function escalate(uint256 idSeed) external {
        (uint256 id, bool ok) = _pick(idSeed);
        if (!ok) return;
        SekishoGate.Withdrawal memory before = gate.getWithdrawal(id);
        try gate.escalate(id) {
            ++nEscalate;
            if (before.status != Status.Pending) _violation("escalate from non-Pending");
            if (block.timestamp <= uint256(before.queuedAt) + GRACE) _violation("escalate within GRACE");
            if (gate.getWithdrawal(id).unlockAt != before.queuedAt + LOCK) _violation("escalate unlockAt");
        } catch {}
    }

    function finalize(uint256 idSeed) external {
        (uint256 id, bool ok) = _pick(idSeed);
        if (!ok) return;
        SekishoGate.Withdrawal memory before = gate.getWithdrawal(id);
        try gate.finalize(id) {
            ++nFinalize;
            if (before.status != Status.Locked) _violation("S1: finalize from non-Locked");
            if (block.timestamp < before.unlockAt) _violation("S1: finalize before unlockAt");
            _markReleased(id, gate.PATH_TIMELOCK());
        } catch {}
    }

    function cancel(uint256 idSeed) external {
        (uint256 id, bool ok) = _pick(idSeed);
        if (!ok) return;
        Status s = gate.statusOf(id);
        vm.prank(council);
        try gate.cancel(id) {
            ++nCancel;
            if (s != Status.Pending && s != Status.Locked) _violation("cancel from a final status");
        } catch {}
    }

    function releaseEarly(uint256 idSeed) external {
        (uint256 id, bool ok) = _pick(idSeed);
        if (!ok) return;
        Status s = gate.statusOf(id);
        vm.prank(council);
        try gate.releaseEarly(id) {
            ++nReleaseEarly;
            if (s != Status.Locked) _violation("S1: releaseEarly from non-Locked");
            _markReleased(id, gate.PATH_COUNCIL());
        } catch {}
    }

    /// @dev Non-council callers must never succeed at council actions.
    function strangerCouncilAction(uint256 idSeed, bool release) external {
        (uint256 id, bool ok) = _pick(idSeed);
        if (!ok) return;
        vm.prank(address(0xBAD));
        if (release) {
            try gate.releaseEarly(id) {
                _violation("stranger released");
            } catch {}
        } else {
            try gate.cancel(id) {
                _violation("stranger cancelled");
            } catch {}
        }
    }

    // ---------------------------------------------------------------- time

    function warpShort(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 45 minutes));
    }

    function warpLong(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1 hours, 8 days));
    }

    // ---------------------------------------------------------------- configuration

    function proposeConfig(uint256 seed) external {
        StubCodec c = new StubCodec(keccak256(abi.encode("template", seed)));
        MockVerifier v = new MockVerifier();
        v.setMode(MockVerifier.Mode.AcceptAll); // must never matter for withdrawals queued earlier
        ConfigEpoch memory e = ConfigEpoch({
            modelId: keccak256(abi.encode("model", seed)),
            configHash: keccak256(abi.encode("config", seed)),
            policy: 1,
            codec: c,
            templateHash: c.templateHash(),
            verifier: v
        });
        vm.prank(council);
        try config.proposeConfig(e) {} catch {}
    }

    function applyConfig() external {
        try config.applyConfig() {
            ++nConfigApplied;
        } catch {}
    }

    function cancelProposal() external {
        vm.prank(council);
        try config.cancelProposal() {} catch {}
    }
}
