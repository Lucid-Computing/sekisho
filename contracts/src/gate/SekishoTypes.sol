// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice Features the gate computes in `queue` from contract state only. SPEC § 2.2.
struct Features {
    uint16 tokenIndex; // index into the gate's registered token list (mock WETH = 0, USDC = 1)
    uint32 amountBps; // min(amount * 10_000 / bridgeBalance, 99_999); 99_999 if balance == 0
    uint32 outflow1hBps; // current clock-hour queued outflow / bridgeBalance, clamped to 99_999
    uint32 outflow24hBps; // last 24 clock-hours queued outflow / bridgeBalance, clamped to 99_999
    uint16 count1h; // withdrawals queued in the current clock hour, all tokens, clamped to 9_999
    bool newRecipient; // true on the first withdrawal to this L1 recipient
}

/// @notice Lifecycle of a withdrawal in the gate.
enum Status {
    None,
    Pending,
    Released,
    Locked,
    Cancelled
}

/// @notice The model's verdict. `None` is never accepted by `submitVerdict`.
enum Verdict {
    None,
    Clean,
    Suspicious
}
