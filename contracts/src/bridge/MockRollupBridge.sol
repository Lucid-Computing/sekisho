// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice The ERC-20 calls the bridge makes.
interface IERC20Transfer {
    /// @notice ERC-20 transfer.
    function transfer(address to, uint256 amount) external returns (bool);
    /// @notice ERC-20 transferFrom.
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    /// @notice ERC-20 balanceOf.
    function balanceOf(address account) external view returns (uint256);
}

/// @notice The gate call the bridge makes.
interface ISekishoGateQueue {
    /// @notice Queue a withdrawal in the gate; returns its id.
    function queue(address token, uint256 amount, address recipient) external returns (uint256 id);
}

/// @title MockRollupBridge
/// @notice Stands in for the L1 side of a ZK rollup bridge. SPEC § 2.1.
/// @dev ERC-20 only. It does not verify rollup state: the operator posts withdrawals as if the rollup had
/// finalised them. Funds leave only through `payout`, which only the gate can call.
contract MockRollupBridge {
    /// @notice Most tokens the bridge can register: `tokenIndex` is a 2-digit codec field.
    /// @dev The codec may name fewer tokens (PromptCodec names 2). The gate's constructor refuses a bridge
    /// whose registered tokens its epoch-0 codec cannot encode.
    uint256 public constant MAX_TOKENS = 100;

    /// @notice A withdrawal the operator posted and the gate queued.
    struct PostedWithdrawal {
        address token;
        uint256 amount;
        address recipient;
        bool paid;
    }

    /// @notice The only address that can post finalised withdrawals.
    address public immutable operator;
    /// @notice The only address that can call `payout`.
    address public immutable gate;

    address[] internal _tokens;
    mapping(address token => uint256) internal _indexPlusOne;

    /// @notice Sum of deposits per token.
    mapping(address token => uint256) public totalDeposited;
    /// @notice Sum of payouts per token.
    mapping(address token => uint256) public totalPaidOut;
    /// @notice Posted withdrawals by gate withdrawal id.
    mapping(uint256 id => PostedWithdrawal) public withdrawals;

    /// @notice A user deposited `amount` of `token` for `l2Recipient`.
    event Deposited(address indexed token, address indexed from, address indexed l2Recipient, uint256 amount);
    /// @notice The operator posted a withdrawal and the gate queued it under `id`.
    event WithdrawalFinalised(
        uint256 indexed id, address indexed token, uint256 amount, address indexed l1Recipient, bytes32 l2TxHash
    );
    /// @notice The gate released withdrawal `id`.
    event PaidOut(uint256 indexed id, address indexed token, uint256 amount, address indexed recipient);

    /// @notice A required address is zero.
    error ZeroAddress();
    /// @notice The token list is empty, too long, or has a duplicate.
    error BadTokenList();
    /// @notice The token is not registered.
    error UnknownToken(address token);
    /// @notice The amount is zero.
    error ZeroAmount();
    /// @notice The caller is not the operator.
    error NotOperator();
    /// @notice The caller is not the gate.
    error NotGate();
    /// @notice The withdrawal does not exist or was already paid.
    error NotPayable(uint256 id);
    /// @notice The gate returned an id that is already in use.
    error DuplicateId(uint256 id);
    /// @notice The bridge's balance or its deposit accounting cannot cover the payout.
    error InsufficientFunds(uint256 id);
    /// @notice An ERC-20 call returned false.
    error TransferFailed();

    /// @param operator_ The operator role (attack surface in scenario D2).
    /// @param gate_ The gate. Deployed after the bridge, so callers pass its predicted address.
    /// @param tokens_ The fixed registered token list. Its order is the codec's `tokenIndex`.
    constructor(address operator_, address gate_, address[] memory tokens_) {
        if (operator_ == address(0) || gate_ == address(0)) revert ZeroAddress();
        uint256 n = tokens_.length;
        if (n == 0 || n > MAX_TOKENS) revert BadTokenList();
        for (uint256 i; i < n; ++i) {
            address t = tokens_[i];
            // forge-lint: disable-next-line(require-revert-in-loop) constructor input check, bounded by MAX_TOKENS
            if (t == address(0)) revert ZeroAddress();
            // forge-lint: disable-next-line(require-revert-in-loop) constructor input check, bounded by MAX_TOKENS
            if (_indexPlusOne[t] != 0) revert BadTokenList();
            _indexPlusOne[t] = i + 1;
            _tokens.push(t);
        }
        operator = operator_;
        gate = gate_;
    }

    /// @notice Deposit `amount` of a registered `token` for `l2Recipient`. The sender must have approved the bridge.
    /// @param token Registered ERC-20.
    /// @param amount Amount in base units, non-zero.
    /// @param l2Recipient Recipient on the rollup (recorded in the event only).
    function deposit(address token, uint256 amount, address l2Recipient) external {
        if (_indexPlusOne[token] == 0) revert UnknownToken(token);
        if (amount == 0) revert ZeroAmount();
        totalDeposited[token] += amount;
        emit Deposited(token, msg.sender, l2Recipient, amount);
        if (!IERC20Transfer(token).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
    }

    /// @notice Post a withdrawal as if the rollup had finalised it, and queue it in the gate.
    /// @param token Registered ERC-20.
    /// @param amount Amount in base units, non-zero.
    /// @param l1Recipient Recipient on L1, non-zero.
    /// @param l2TxHash The rollup transaction hash (recorded in the event only).
    /// @return withdrawalId The gate's withdrawal id.
    function finaliseWithdrawal(address token, uint256 amount, address l1Recipient, bytes32 l2TxHash)
        external
        returns (uint256 withdrawalId)
    {
        if (msg.sender != operator) revert NotOperator();
        if (_indexPlusOne[token] == 0) revert UnknownToken(token);
        if (amount == 0) revert ZeroAmount();
        if (l1Recipient == address(0)) revert ZeroAddress();
        withdrawalId = ISekishoGateQueue(gate).queue(token, amount, l1Recipient);
        PostedWithdrawal storage w = withdrawals[withdrawalId];
        if (w.token != address(0)) revert DuplicateId(withdrawalId);
        w.token = token;
        w.amount = amount;
        w.recipient = l1Recipient;
        // forge-lint: disable-next-line(reentrancy-events) the id comes from the trusted gate call
        emit WithdrawalFinalised(withdrawalId, token, amount, l1Recipient, l2TxHash);
    }

    /// @notice Pay withdrawal `withdrawalId` to its recipient. Only the gate can call it.
    /// @dev Reverts if the bridge's balance is short, or if the payout would take the token's total paid out
    /// above its total deposited (invariant S4 holds even if someone sends tokens to the bridge directly).
    /// @param withdrawalId The gate's withdrawal id.
    function payout(uint256 withdrawalId) external {
        if (msg.sender != gate) revert NotGate();
        PostedWithdrawal storage w = withdrawals[withdrawalId];
        address token = w.token;
        if (token == address(0) || w.paid) revert NotPayable(withdrawalId);
        uint256 amount = w.amount;
        uint256 paidAfter = totalPaidOut[token] + amount;
        if (paidAfter > totalDeposited[token] || IERC20Transfer(token).balanceOf(address(this)) < amount) {
            revert InsufficientFunds(withdrawalId);
        }
        w.paid = true;
        totalPaidOut[token] = paidAfter;
        emit PaidOut(withdrawalId, token, amount, w.recipient);
        if (!IERC20Transfer(token).transfer(w.recipient, amount)) revert TransferFailed();
    }

    /// @notice Position of `token` in the registered list; reverts if it is not registered.
    /// @param token ERC-20 address.
    /// @return The token index used by the codec.
    function tokenIndexOf(address token) external view returns (uint16) {
        uint256 i = _indexPlusOne[token];
        if (i == 0) revert UnknownToken(token);
        // forge-lint: disable-next-line(unsafe-typecast) i <= MAX_TOKENS = 100
        return uint16(i - 1);
    }

    /// @notice Whether `token` is registered.
    /// @param token ERC-20 address.
    /// @return True if registered.
    function isRegistered(address token) external view returns (bool) {
        return _indexPlusOne[token] != 0;
    }

    /// @notice The registered token at `index`.
    /// @param index Token index.
    /// @return The token address.
    function tokenAt(uint256 index) external view returns (address) {
        return _tokens[index];
    }

    /// @notice Number of registered tokens.
    /// @return The count.
    function tokenCount() external view returns (uint256) {
        return _tokens.length;
    }
}
