// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

// The enum is imported as `VerdictKind` so the spec's event name `Verdict` stays free. The ABI type is the
// same enum (uint8).
import {Features, Status, Verdict as VerdictKind} from "./SekishoTypes.sol";
import {IPromptCodec} from "./IPromptCodec.sol";
import {IInferenceVerifier} from "../verifier/IInferenceVerifier.sol";
import {SekishoConfig, ConfigEpoch} from "./SekishoConfig.sol";

/// @notice The bridge calls the gate makes. Declared here so the gate imports no concrete bridge.
interface ISekishoBridge {
    /// @notice Pay withdrawal `withdrawalId` to its recipient.
    function payout(uint256 withdrawalId) external;
    /// @notice Index of a registered token; reverts if unregistered.
    function tokenIndexOf(address token) external view returns (uint16);
    /// @notice The gate address the bridge trusts.
    function gate() external view returns (address);
    /// @notice Number of registered tokens; their indices run from 0 to this value minus one.
    function tokenCount() external view returns (uint256);
}

/// @notice The ERC-20 call the gate makes.
interface IERC20Balance {
    /// @notice ERC-20 balanceOf.
    function balanceOf(address account) external view returns (uint256);
}

/// @title SekishoGate
/// @notice Releases or locks bridge withdrawals based on a verified proof of a model's verdict. SPEC § 2.2.
/// @dev The gate computes the claim digest itself and acts only if the epoch's verifier accepts a proof of it.
/// It depends on interfaces only: IPromptCodec, IInferenceVerifier, and SekishoConfig for epochs.
contract SekishoGate {
    /// @notice One withdrawal. `features` are computed in `queue` from contract state only.
    struct Withdrawal {
        address token;
        uint256 amount;
        address recipient;
        uint64 queuedAt;
        uint64 unlockAt; // 0 until locked
        uint64 configEpoch; // SekishoConfig epoch snapshotted at queue time
        Status status;
        VerdictKind verdict;
        Features features;
    }

    /// @dev One clock-hour bucket. Amounts saturate at type(uint192).max, far above any real balance.
    struct Bucket {
        uint64 hourId;
        uint192 amount;
    }

    /// @dev The global count1h bucket.
    struct CountBucket {
        uint64 hourId;
        uint16 count;
    }

    /// @notice Clamp for basis-point features (5-digit codec field).
    uint32 public constant MAX_BPS = 99_999;
    /// @notice Clamp for count1h (4-digit codec field).
    uint16 public constant MAX_COUNT = 9_999;
    /// @notice Number of hourly buckets in the rolling window.
    uint64 public constant WINDOW_HOURS = 24;
    /// @notice Upper bound for LOCK and GRACE, so timestamps never overflow.
    uint64 public constant MAX_DURATION = 3650 days;
    /// @notice Domain tag of the claim digest. SPEC § 2.5.
    bytes32 public constant CLAIM_TAG = keccak256("sekisho.claim.v1");

    /// @notice `Locked` reason: accepted SUSPICIOUS verdict.
    bytes32 public constant REASON_SUSPICIOUS = "suspicious";
    /// @notice `Locked` reason: accepted CLEAN verdict over the fast-path cap.
    bytes32 public constant REASON_CAP = "cap";
    /// @notice `Locked` reason: no verdict within GRACE.
    bytes32 public constant REASON_TIMEOUT = "timeout";
    /// @notice `Released` path: accepted CLEAN verdict within the cap.
    bytes32 public constant PATH_FAST = "fast";
    /// @notice `Released` path: `finalize` at or after `unlockAt`.
    bytes32 public constant PATH_TIMELOCK = "timelock";
    /// @notice `Released` path: council release.
    bytes32 public constant PATH_COUNCIL = "council";

    /// @notice The bridge: the only caller of `queue`, and the payer.
    ISekishoBridge public immutable bridge;
    /// @notice Configuration epochs.
    SekishoConfig public immutable config;
    /// @notice The council, copied from `config` at deployment.
    address public immutable council;
    /// @notice Lock delay after SUSPICIOUS, and the slow path.
    uint64 public immutable LOCK;
    /// @notice Window after queueing in which a verdict is accepted.
    uint64 public immutable GRACE;
    /// @notice Share of the bridge's token balance that can leave through the fast path per 24 clock-hours.
    uint16 public immutable FAST_CAP_BPS;

    uint256 internal _nextId = 1;
    mapping(uint256 id => Withdrawal) internal _withdrawals;
    /// @notice Whether an L1 recipient has been seen in a queued withdrawal.
    mapping(address recipient => bool) public seenRecipient;
    mapping(address token => Bucket[24]) internal _outflow;
    mapping(address token => Bucket[24]) internal _fastOutflow;
    CountBucket internal _count;

    /// @notice Withdrawal `id` was queued with `features` under epoch `configEpoch`.
    event Queued(
        uint256 indexed id,
        address indexed token,
        uint256 amount,
        address indexed recipient,
        uint64 configEpoch,
        Features features
    );
    /// @notice A verdict `v` for `id` was accepted through `route`, for claim `digest`.
    event Verdict(uint256 indexed id, VerdictKind v, bytes32 route, bytes32 digest);
    /// @notice Withdrawal `id` is locked until `unlockAt` for `reason`.
    event Locked(uint256 indexed id, uint64 unlockAt, bytes32 reason);
    /// @notice Withdrawal `id` was released through `path`.
    event Released(uint256 indexed id, bytes32 path);
    /// @notice The council cancelled withdrawal `id`; funds stay in the bridge.
    event Cancelled(uint256 indexed id);

    /// @notice A required address is zero.
    error ZeroAddress();
    /// @notice A required parameter is zero.
    error ZeroParameter();
    /// @notice A parameter is above its bound.
    error ParameterTooLarge();
    /// @notice The bridge does not point back to this gate.
    error BridgeMismatch(address bridgeGate);
    /// @notice The caller is not the bridge.
    error NotBridge();
    /// @notice The caller is not the council.
    error NotCouncil();
    /// @notice No withdrawal with this id.
    error UnknownWithdrawal(uint256 id);
    /// @notice `Verdict.None` is never accepted.
    error InvalidVerdict();
    /// @notice The withdrawal is not in the status the action needs.
    error WrongStatus(uint256 id, Status status);
    /// @notice The verdict came after `queuedAt + GRACE`.
    error GraceExpired(uint256 id);
    /// @notice `escalate` came before `queuedAt + GRACE` ended.
    error GraceNotExpired(uint256 id);
    /// @notice `finalize` came before `unlockAt`.
    error StillLocked(uint256 id, uint64 unlockAt);
    /// @notice The verifier refused the proof for `digest`.
    error ProofRejected(uint256 id, bytes32 digest);
    /// @notice The epoch's codec reports a template hash other than the pinned one.
    error TemplateMismatch(bytes32 expected, bytes32 actual);
    /// @notice LOCK must be above GRACE, or a lock set at `queuedAt + LOCK` could already have expired.
    error LockNotAboveGrace(uint64 lock, uint64 grace);
    /// @notice The epoch-0 codec cannot build a request for this registered token index.
    error CodecCannotEncodeToken(uint16 tokenIndex);

    /// @param bridge_ The bridge. It must already point to this gate's address.
    /// @param config_ The configuration contract.
    /// @dev Both slow-path locks (`cap` and `timeout`) set `unlockAt = queuedAt + LOCK`. A `cap` lock happens at
    /// or before `queuedAt + GRACE`, so LOCK > GRACE keeps it from being final in the same block. The epoch-0
    /// codec must encode every registered token index, or withdrawals of that token could never get a verdict.
    /// @param lock LOCK in seconds, above `grace`.
    /// @param grace GRACE in seconds.
    /// @param fastCapBps FAST_CAP_BPS, at most 10_000.
    constructor(address bridge_, SekishoConfig config_, uint64 lock, uint64 grace, uint16 fastCapBps) {
        if (bridge_ == address(0) || address(config_) == address(0)) revert ZeroAddress();
        if (lock == 0 || grace == 0 || fastCapBps == 0) revert ZeroParameter();
        if (lock > MAX_DURATION || grace > MAX_DURATION || fastCapBps > 10_000) revert ParameterTooLarge();
        if (lock <= grace) revert LockNotAboveGrace(lock, grace);
        address bridgeGate = ISekishoBridge(bridge_).gate();
        if (bridgeGate != address(this)) revert BridgeMismatch(bridgeGate);
        address council_ = config_.council();
        if (council_ == address(0)) revert ZeroAddress();
        _checkTokensEncode(ISekishoBridge(bridge_).tokenCount(), config_.epoch(0).codec);
        bridge = ISekishoBridge(bridge_);
        config = config_;
        council = council_;
        LOCK = lock;
        GRACE = grace;
        FAST_CAP_BPS = fastCapBps;
    }

    // ---------------------------------------------------------------- state changes

    /// @notice Queue a withdrawal the bridge finalised. Computes and stores its features.
    /// @param token Registered ERC-20.
    /// @param amount Amount in base units.
    /// @param recipient L1 recipient.
    /// @return id The new withdrawal id (ids start at 1).
    function queue(address token, uint256 amount, address recipient) external returns (uint256 id) {
        if (msg.sender != address(bridge)) revert NotBridge();
        Features memory f = _recordFeatures(token, amount, recipient);
        id = _nextId++;
        uint64 epochIndex = config.currentEpoch();
        Withdrawal storage w = _withdrawals[id];
        w.token = token;
        w.amount = amount;
        w.recipient = recipient;
        // forge-lint: disable-next-line(unsafe-typecast) timestamps fit in uint64
        w.queuedAt = uint64(block.timestamp);
        w.configEpoch = epochIndex;
        w.status = Status.Pending;
        w.features = f;
        emit Queued(id, token, amount, recipient, epochIndex, f);
    }

    /// @notice Submit a verdict with its proof. Anyone can call it: the proof is the authority, not the sender.
    /// @dev Computes `claimDigestOf(id, v)` under the withdrawal's epoch and asks that epoch's verifier.
    /// A refused proof reverts, so state is unchanged. CLEAN releases within the fast-path cap, else locks
    /// with reason `cap`. SUSPICIOUS locks until `now + LOCK`.
    /// @param id Withdrawal id.
    /// @param v Clean or Suspicious.
    /// @param proof Route-specific proof bytes.
    function submitVerdict(uint256 id, VerdictKind v, bytes calldata proof) external {
        if (v == VerdictKind.None) revert InvalidVerdict();
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Pending) revert WrongStatus(id, w.status);
        if (block.timestamp > uint256(w.queuedAt) + GRACE) revert GraceExpired(id);

        ConfigEpoch memory e = config.epoch(w.configEpoch);
        bytes32 digest = _claimDigest(id, v, w.features, e);
        if (!e.verifier.verify(digest, proof)) revert ProofRejected(id, digest);

        w.verdict = v;
        emit Verdict(id, v, e.verifier.route(), digest);

        if (v == VerdictKind.Clean) {
            address token = w.token;
            uint256 amount = w.amount;
            uint64 hourId = _hourId();
            Bucket[24] storage fast = _fastOutflow[token];
            uint256 fastOut24h = _sumLive(fast, hourId) + amount;
            uint256 bal = IERC20Balance(token).balanceOf(address(bridge));
            if (_withinCap(fastOut24h, bal)) {
                _addToBucket(fast, hourId, amount);
                w.status = Status.Released;
                emit Released(id, PATH_FAST);
                bridge.payout(id);
            } else {
                _lock(w, id, w.queuedAt + LOCK, REASON_CAP);
            }
        } else {
            // forge-lint: disable-next-line(unsafe-typecast) timestamps fit in uint64
            _lock(w, id, uint64(block.timestamp) + LOCK, REASON_SUSPICIOUS);
        }
    }

    /// @notice Move a withdrawal with no verdict to the slow path once GRACE has passed. Anyone can call it.
    /// @param id Withdrawal id.
    function escalate(uint256 id) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Pending) revert WrongStatus(id, w.status);
        if (block.timestamp <= uint256(w.queuedAt) + GRACE) revert GraceNotExpired(id);
        _lock(w, id, w.queuedAt + LOCK, REASON_TIMEOUT);
    }

    /// @notice Release a locked withdrawal at or after `unlockAt`. Anyone can call it.
    /// @param id Withdrawal id.
    function finalize(uint256 id) external {
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Locked) revert WrongStatus(id, w.status);
        if (block.timestamp < w.unlockAt) revert StillLocked(id, w.unlockAt);
        w.status = Status.Released;
        emit Released(id, PATH_TIMELOCK);
        bridge.payout(id);
    }

    /// @notice Council: cancel a pending or locked withdrawal. Funds stay in the bridge.
    /// @param id Withdrawal id.
    function cancel(uint256 id) external {
        if (msg.sender != council) revert NotCouncil();
        Withdrawal storage w = _withdrawals[id];
        Status s = w.status;
        if (s != Status.Pending && s != Status.Locked) revert WrongStatus(id, s);
        w.status = Status.Cancelled;
        emit Cancelled(id);
    }

    /// @notice Council: release a locked withdrawal before `unlockAt`.
    /// @param id Withdrawal id.
    function releaseEarly(uint256 id) external {
        if (msg.sender != council) revert NotCouncil();
        Withdrawal storage w = _withdrawals[id];
        if (w.status != Status.Locked) revert WrongStatus(id, w.status);
        w.status = Status.Released;
        emit Released(id, PATH_COUNCIL);
        bridge.payout(id);
    }

    // ---------------------------------------------------------------- views

    /// @notice The request token ids for withdrawal `id` and verdict `v`, under the withdrawal's epoch codec.
    /// @param id Withdrawal id.
    /// @param v Clean or Suspicious.
    /// @return tokens The T token ids.
    function requestOf(uint256 id, VerdictKind v) external view returns (uint32[] memory tokens) {
        Withdrawal storage w = _existing(id);
        ConfigEpoch memory e = config.epoch(w.configEpoch);
        // forge-lint: disable-next-line(unused-return) r and e are fixed by the codec; callers read them from the codec
        (tokens,,) = e.codec.requestTokens(block.chainid, address(this), id, w.features, v);
    }

    /// @notice The request hash for withdrawal `id` and verdict `v`, under the withdrawal's epoch codec.
    /// @param id Withdrawal id.
    /// @param v Clean or Suspicious.
    /// @return The request hash.
    function requestHashOf(uint256 id, VerdictKind v) external view returns (bytes32) {
        Withdrawal storage w = _existing(id);
        ConfigEpoch memory e = config.epoch(w.configEpoch);
        return e.codec.requestHash(block.chainid, address(this), id, w.features, v);
    }

    /// @notice The claim digest a proof must bind for withdrawal `id` and verdict `v`. SPEC § 2.5.
    /// @param id Withdrawal id.
    /// @param v Clean or Suspicious.
    /// @return The claim digest.
    function claimDigestOf(uint256 id, VerdictKind v) external view returns (bytes32) {
        if (v == VerdictKind.None) revert InvalidVerdict();
        Withdrawal storage w = _existing(id);
        return _claimDigest(id, v, w.features, config.epoch(w.configEpoch));
    }

    /// @notice The stored withdrawal.
    /// @param id Withdrawal id.
    /// @return The withdrawal.
    function getWithdrawal(uint256 id) external view returns (Withdrawal memory) {
        return _existing(id);
    }

    /// @notice The features stored at queue time.
    /// @param id Withdrawal id.
    /// @return The features.
    function featuresOf(uint256 id) external view returns (Features memory) {
        return _existing(id).features;
    }

    /// @notice The withdrawal's status (None if it does not exist).
    /// @param id Withdrawal id.
    /// @return The status.
    function statusOf(uint256 id) external view returns (Status) {
        return _withdrawals[id].status;
    }

    /// @notice Number of withdrawals queued so far; ids run from 1 to this value.
    /// @return The count.
    function withdrawalCount() external view returns (uint256) {
        return _nextId - 1;
    }

    /// @notice Queued outflow of `token` over the last 24 clock-hours.
    /// @param token ERC-20 address.
    /// @return The amount in base units.
    function outflow24h(address token) external view returns (uint256) {
        return _sumLive(_outflow[token], _hourId());
    }

    /// @notice Fast-path outflow of `token` over the last 24 clock-hours.
    /// @param token ERC-20 address.
    /// @return The amount in base units.
    function fastOutflow24h(address token) external view returns (uint256) {
        return _sumLive(_fastOutflow[token], _hourId());
    }

    // ---------------------------------------------------------------- internals

    /// @dev Trial-encodes one request per registered token index with `codec`; reverts on the first it refuses.
    function _checkTokensEncode(uint256 count, IPromptCodec codec) internal view {
        if (count > type(uint16).max) revert ParameterTooLarge();
        Features memory f;
        for (uint256 i; i < count; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast) i < count <= type(uint16).max
            f.tokenIndex = uint16(i);
            // forge-lint: disable-next-line(calls-loop) constructor check against the configured codec, at most 100 tokens
            try codec.requestHash(block.chainid, address(this), 1, f, VerdictKind.Clean) returns (bytes32) {}
            catch {
                // forge-lint: disable-next-line(require-revert-in-loop) constructor input check
                revert CodecCannotEncodeToken(f.tokenIndex);
            }
        }
    }

    function _existing(uint256 id) internal view returns (Withdrawal storage w) {
        w = _withdrawals[id];
        if (w.status == Status.None) revert UnknownWithdrawal(id);
    }

    /// @dev Updates the outflow buckets, count1h and recipient tracking, and returns the features. SPEC § 2.2.
    function _recordFeatures(address token, uint256 amount, address recipient) internal returns (Features memory f) {
        f.tokenIndex = bridge.tokenIndexOf(token);
        uint256 bal = IERC20Balance(token).balanceOf(address(bridge));
        uint64 hourId = _hourId();

        Bucket[24] storage buckets = _outflow[token];
        f.amountBps = _bps(amount, bal);
        f.outflow1hBps = _bps(_addToBucket(buckets, hourId, amount), bal);
        f.outflow24hBps = _bps(_sumLive(buckets, hourId), bal);

        CountBucket memory c = _count;
        if (c.hourId != hourId) {
            c.hourId = hourId;
            c.count = 0;
        }
        if (c.count < MAX_COUNT) ++c.count;
        _count = c;
        f.count1h = c.count;

        f.newRecipient = !seenRecipient[recipient];
        if (f.newRecipient) seenRecipient[recipient] = true;
    }

    function _claimDigest(uint256 id, VerdictKind v, Features memory f, ConfigEpoch memory e)
        internal
        view
        returns (bytes32)
    {
        bytes32 actual = e.codec.templateHash();
        if (actual != e.templateHash) revert TemplateMismatch(e.templateHash, actual);
        bytes32 requestHash = e.codec.requestHash(block.chainid, address(this), id, f, v);
        return keccak256(abi.encode(CLAIM_TAG, e.modelId, e.configHash, requestHash, e.policy));
    }

    function _lock(Withdrawal storage w, uint256 id, uint64 unlockAt, bytes32 reason) internal {
        w.status = Status.Locked;
        w.unlockAt = unlockAt;
        emit Locked(id, unlockAt, reason);
    }

    function _hourId() internal view returns (uint64) {
        // forge-lint: disable-next-line(unsafe-typecast) timestamps fit in uint64
        return uint64(block.timestamp / 3600);
    }

    /// @dev Adds `amount` to the bucket of `hourId`, resetting it if stale. Returns the bucket's new amount.
    function _addToBucket(Bucket[24] storage buckets, uint64 hourId, uint256 amount) internal returns (uint256) {
        Bucket storage b = buckets[hourId % WINDOW_HOURS];
        uint256 current = b.hourId == hourId ? b.amount : 0;
        uint256 room = type(uint192).max - current;
        uint256 next = amount >= room ? type(uint192).max : current + amount;
        b.hourId = hourId;
        // forge-lint: disable-next-line(unsafe-typecast) next is saturated at type(uint192).max above
        b.amount = uint192(next);
        return next;
    }

    /// @dev Sum of the buckets with `bucket.hourId + 24 > hourId`. Cannot overflow: 24 * 2^192 < 2^256.
    function _sumLive(Bucket[24] storage buckets, uint64 hourId) internal view returns (uint256 sum) {
        for (uint256 i; i < WINDOW_HOURS; ++i) {
            Bucket memory b = buckets[i];
            if (uint256(b.hourId) + WINDOW_HOURS > hourId) sum += b.amount;
        }
    }

    /// @dev min(value * 10_000 / bal, 99_999), and 99_999 if bal == 0. Never overflows.
    function _bps(uint256 value, uint256 bal) internal pure returns (uint32) {
        if (bal == 0) return MAX_BPS;
        if (value / 10 >= bal) return MAX_BPS; // value >= 10 * bal, so at least 100_000 bps
        uint256 q;
        if (value <= type(uint256).max / 10_000) {
            q = (value * 10_000) / bal;
        } else {
            // Only reachable when bal > 1e72: rounds down, which is harmless at that scale.
            q = value / (bal / 10_000);
        }
        // forge-lint: disable-next-line(unsafe-typecast) q <= MAX_BPS on this branch
        return q > MAX_BPS ? MAX_BPS : uint32(q);
    }

    /// @dev fastOut * 10_000 <= bal * FAST_CAP_BPS without overflow. Errs toward locking.
    function _withinCap(uint256 fastOut, uint256 bal) internal view returns (bool) {
        if (fastOut > bal) return false; // FAST_CAP_BPS <= 10_000
        if (bal <= type(uint256).max / 10_000) return fastOut * 10_000 <= bal * FAST_CAP_BPS;
        // forge-lint: disable-next-line(divide-before-multiply) rounding down the cap is the safe direction
        return fastOut <= (bal / 10_000) * FAST_CAP_BPS;
    }
}
