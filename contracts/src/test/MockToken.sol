// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title MockToken
/// @notice Minimal ERC-20 for the demo (mock WETH, mock USDC). Anyone can mint. Never use it for real value.
contract MockToken {
    /// @notice Token name.
    string public name;
    /// @notice Token symbol.
    string public symbol;
    /// @notice Number of decimals (18 for mock WETH, 6 for mock USDC).
    uint8 public immutable decimals;
    /// @notice Total supply.
    uint256 public totalSupply;
    /// @notice Balance of each account.
    mapping(address account => uint256) public balanceOf;
    /// @notice Allowance given by an owner to a spender.
    mapping(address owner => mapping(address spender => uint256)) public allowance;

    /// @notice Emitted on every transfer, mint included.
    event Transfer(address indexed from, address indexed to, uint256 amount);
    /// @notice Emitted when an allowance is set.
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    /// @notice The sender lacks the balance.
    error InsufficientBalance();
    /// @notice The spender lacks the allowance.
    error InsufficientAllowance();

    /// @param name_ Token name.
    /// @param symbol_ Token symbol.
    /// @param decimals_ Number of decimals.
    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    /// @notice Free mint for the demo.
    /// @param to Receiver.
    /// @param amount Amount in base units.
    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        unchecked {
            balanceOf[to] += amount;
        }
        emit Transfer(address(0), to, amount);
    }

    /// @notice Approve `spender` to move `amount` of the sender's tokens.
    /// @param spender Spender.
    /// @param amount Allowance.
    /// @return Always true.
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    /// @notice Transfer `amount` to `to`.
    /// @param to Receiver.
    /// @param amount Amount in base units.
    /// @return Always true; reverts on failure.
    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    /// @notice Transfer `amount` from `from` to `to` using the sender's allowance.
    /// @param from Owner.
    /// @param to Receiver.
    /// @param amount Amount in base units.
    /// @return Always true; reverts on failure.
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            unchecked {
                allowance[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = bal - amount;
            balanceOf[to] += amount;
        }
        emit Transfer(from, to, amount);
    }
}
