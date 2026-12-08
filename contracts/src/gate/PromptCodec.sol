// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Features, Verdict} from "./SekishoTypes.sol";
import {IPromptCodec} from "./IPromptCodec.sol";
import {PromptTemplate as PT} from "./PromptTemplate.sol";

/// @title PromptCodec
/// @notice Builds the FlashProve request for one withdrawal and one verdict by placing token ids. SPEC § 2.3.
/// @dev Layout A. Positions 0 to P - 1 hold the prompt (template tokens, with each feature written as
///      fixed-width decimal digit tokens), P the verdict token, P + 1 the end token, P + 2 to P + 81 the
///      domain separator (chainId 20 digits, gate 40 lowercase hex, withdrawalId 20 digits), then the
///      filler token up to T. The range is r = P - 1, e = P + 1. The request file is the T tokens, then r,
///      then e, each a uint32 little-endian word. The template data lives in the generated PromptTemplate
///      library. The pipeline mirror is pipeline/sekisho/codec.py; a differential test keeps them equal.
///      Immutable: no owner, no storage, no upgrade path.
contract PromptCodec is IPromptCodec {
    /// @notice The verdict is Verdict.None.
    error InvalidVerdict();
    /// @notice chainId does not fit 20 decimal digits.
    error ChainIdTooLarge(uint256 chainId);
    /// @notice withdrawalId does not fit 20 decimal digits.
    error WithdrawalIdTooLarge(uint256 withdrawalId);
    /// @notice A feature does not fit its fixed width. `field` is its index in the canonical field order
    ///         (1 tokenIndex, 2 amountBps, 3 outflow1hBps, 4 outflow24hBps, 5 count1h).
    error FieldTooWide(uint8 field, uint256 value);
    /// @notice tokenIndex has no token name in the template.
    error UnknownTokenIndex(uint16 tokenIndex);

    uint8 internal constant FIELD_TOKEN_INDEX = 1;
    uint8 internal constant FIELD_AMOUNT_BPS = 2;
    uint8 internal constant FIELD_OUTFLOW_1H_BPS = 3;
    uint8 internal constant FIELD_OUTFLOW_24H_BPS = 4;
    uint8 internal constant FIELD_COUNT_1H = 5;

    /// @notice Bytes in a request file: T tokens, r and e, four bytes each.
    uint256 public constant FILE_LEN = 4 * (PT.T + 2);
    uint256 internal constant ID_LIMIT = 1e20;
    uint256 internal constant DOMAIN_END = PT.POS_WITHDRAWAL_ID + 20;
    uint256 internal constant FIELD_COUNT = 10;
    bytes internal constant TEMPLATE_TAG = "sekisho.template.v1";

    bytes32 private immutable TEMPLATE_HASH;

    constructor() {
        TEMPLATE_HASH = keccak256(canonicalTemplate());
    }

    /// @inheritdoc IPromptCodec
    function requestTokens(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external pure returns (uint32[] memory tokens, uint32 r, uint32 e) {
        bytes memory file = _requestFile(chainId, gate, withdrawalId, features, verdict);
        uint256 t = PT.T;
        tokens = new uint32[](t);
        assembly ("memory-safe") {
            let src := add(file, 0x20)
            let dst := add(tokens, 0x20)
            for { let i := 0 } lt(i, t) { i := add(i, 1) } {
                let w := shr(224, mload(add(src, shl(2, i))))
                let v := or(or(shl(24, and(w, 0xff)), shl(8, and(w, 0xff00))), or(and(shr(8, w), 0xff00), shr(24, w)))
                mstore(add(dst, shl(5, i)), v)
            }
        }
        r = PT.R;
        e = PT.E;
    }

    /// @inheritdoc IPromptCodec
    function requestHash(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external pure returns (bytes32) {
        return keccak256(_requestFile(chainId, gate, withdrawalId, features, verdict));
    }

    /// @notice The exact FlashProve request file bytes (4 * (T + 2) bytes) for one withdrawal and verdict.
    /// @param chainId Chain id written into the domain separator.
    /// @param gate Gate address written into the domain separator.
    /// @param withdrawalId Withdrawal id written into the domain separator.
    /// @param features Features stored by the gate at queue time.
    /// @param verdict Clean or Suspicious; reverts on None.
    /// @return The request file: T tokens, r, e, each a uint32 little-endian word.
    function requestFile(
        uint256 chainId,
        address gate,
        uint256 withdrawalId,
        Features calldata features,
        Verdict verdict
    ) external pure returns (bytes memory) {
        return _requestFile(chainId, gate, withdrawalId, features, verdict);
    }

    /// @inheritdoc IPromptCodec
    function templateHash() external view returns (bytes32) {
        return TEMPLATE_HASH;
    }

    /// @notice The canonical template encoding that `templateHash` hashes (fixtures/template/README.md).
    /// @return out "sekisho.template.v1", then uint32 little-endian words: T, P, r, e, the clean, suspicious,
    ///         end and filler ids, 10 digit ids, 16 hex ids, name count, name length, the name ids, the field
    ///         count, (position, width) per field in canonical order, then the P prompt tokens.
    function canonicalTemplate() public pure returns (bytes memory out) {
        bytes memory head = new bytes(4 * 36);
        uint256 k = 0;
        k = _word(head, k, PT.T);
        k = _word(head, k, PT.P);
        k = _word(head, k, PT.R);
        k = _word(head, k, PT.E);
        k = _word(head, k, PT.CLEAN_ID);
        k = _word(head, k, PT.SUSPICIOUS_ID);
        k = _word(head, k, PT.END_ID);
        k = _word(head, k, PT.FILLER_ID);
        for (uint256 d; d < 10; ++d) {
            k = _word(head, k, PT.DIGIT_BASE + d);
        }
        for (uint256 h; h < 16; ++h) {
            k = _word(head, k, h < 10 ? PT.DIGIT_BASE + h : PT.HEX_ALPHA_BASE + h - 10);
        }
        k = _word(head, k, PT.NAME_COUNT);
        k = _word(head, k, PT.NAME_LEN);

        bytes memory fields = new bytes(4 * (1 + 2 * FIELD_COUNT));
        uint256 j = 0;
        j = _word(fields, j, FIELD_COUNT);
        j = _field(fields, j, PT.POS_TOKEN_NAME, PT.NAME_LEN);
        j = _field(fields, j, PT.POS_TOKEN_INDEX, 2);
        j = _field(fields, j, PT.POS_AMOUNT_BPS, 5);
        j = _field(fields, j, PT.POS_OUTFLOW_1H_BPS, 5);
        j = _field(fields, j, PT.POS_OUTFLOW_24H_BPS, 5);
        j = _field(fields, j, PT.POS_COUNT_1H, 4);
        j = _field(fields, j, PT.POS_NEW_RECIPIENT, 1);
        j = _field(fields, j, PT.POS_CHAIN_ID, 20);
        j = _field(fields, j, PT.POS_GATE, 40);
        j = _field(fields, j, PT.POS_WITHDRAWAL_ID, 20);

        out = bytes.concat(TEMPLATE_TAG, head, PT.NAMES_LE, fields, PT.PROMPT_LE);
    }

    // ---------------------------------------------------------------------------------------------

    function _requestFile(uint256 chainId, address gate, uint256 withdrawalId, Features calldata f, Verdict verdict)
        internal
        pure
        returns (bytes memory file)
    {
        if (verdict == Verdict.None) revert InvalidVerdict();
        if (chainId >= ID_LIMIT) revert ChainIdTooLarge(chainId);
        if (withdrawalId >= ID_LIMIT) revert WithdrawalIdTooLarge(withdrawalId);
        if (f.tokenIndex >= 1e2) revert FieldTooWide(FIELD_TOKEN_INDEX, f.tokenIndex);
        if (f.amountBps >= 1e5) revert FieldTooWide(FIELD_AMOUNT_BPS, f.amountBps);
        if (f.outflow1hBps >= 1e5) revert FieldTooWide(FIELD_OUTFLOW_1H_BPS, f.outflow1hBps);
        if (f.outflow24hBps >= 1e5) revert FieldTooWide(FIELD_OUTFLOW_24H_BPS, f.outflow24hBps);
        if (f.count1h >= 1e4) revert FieldTooWide(FIELD_COUNT_1H, f.count1h);
        if (f.tokenIndex >= PT.NAME_COUNT) revert UnknownTokenIndex(f.tokenIndex);

        // Zeroed buffer, then the prompt template words. Field slots in the template are zero.
        file = new bytes(FILE_LEN);
        bytes memory prompt = PT.PROMPT_LE;
        bytes memory names = PT.NAMES_LE;
        uint256 nameLen = 4 * PT.NAME_LEN;
        uint256 nameSrc = nameLen * f.tokenIndex;
        uint256 nameDst = 4 * PT.POS_TOKEN_NAME;
        assembly ("memory-safe") {
            let base := add(file, 0x20)
            mcopy(base, add(prompt, 0x20), mload(prompt))
            mcopy(add(base, nameDst), add(add(names, 0x20), nameSrc), nameLen)
        }

        _digits(file, PT.POS_TOKEN_INDEX, 2, f.tokenIndex);
        _digits(file, PT.POS_AMOUNT_BPS, 5, f.amountBps);
        _digits(file, PT.POS_OUTFLOW_1H_BPS, 5, f.outflow1hBps);
        _digits(file, PT.POS_OUTFLOW_24H_BPS, 5, f.outflow24hBps);
        _digits(file, PT.POS_COUNT_1H, 4, f.count1h);
        _digits(file, PT.POS_NEW_RECIPIENT, 1, f.newRecipient ? 1 : 0);

        _put(file, PT.P, verdict == Verdict.Clean ? PT.CLEAN_ID : PT.SUSPICIOUS_ID);
        _put(file, PT.P + 1, PT.END_ID);

        _digits(file, PT.POS_CHAIN_ID, 20, chainId);
        _hex(file, PT.POS_GATE, uint160(gate));
        _digits(file, PT.POS_WITHDRAWAL_ID, 20, withdrawalId);

        if (PT.FILLER_ID != 0) {
            for (uint256 i = DOMAIN_END; i < PT.T; ++i) {
                _put(file, i, PT.FILLER_ID);
            }
        }

        _put(file, PT.T, PT.R);
        _put(file, PT.T + 1, PT.E);
    }

    /// @dev Writes `width` decimal digit tokens of `value` at token position `pos`, most significant first.
    ///      Digit ids are below 256 and the slots are zero, so one byte per token is enough.
    function _digits(bytes memory file, uint256 pos, uint256 width, uint256 value) private pure {
        uint256 base = PT.DIGIT_BASE;
        assembly ("memory-safe") {
            let p := add(add(file, 0x20), shl(2, add(pos, width)))
            for { let i := 0 } lt(i, width) { i := add(i, 1) } {
                p := sub(p, 4)
                mstore8(p, add(base, mod(value, 10)))
                value := div(value, 10)
            }
        }
    }

    /// @dev Writes the 40 lowercase hex character tokens of `value` at token position `pos`.
    function _hex(bytes memory file, uint256 pos, uint256 value) private pure {
        uint256 digitBase = PT.DIGIT_BASE;
        uint256 alphaBase = PT.HEX_ALPHA_BASE;
        assembly ("memory-safe") {
            let p := add(add(file, 0x20), shl(2, add(pos, 40)))
            for { let i := 0 } lt(i, 40) { i := add(i, 1) } {
                p := sub(p, 4)
                let nib := and(value, 0xf)
                let id := add(digitBase, nib)
                if gt(nib, 9) { id := add(alphaBase, sub(nib, 10)) }
                mstore8(p, id)
                value := shr(4, value)
            }
        }
    }

    /// @dev Writes `v` as a uint32 little-endian word at word index `pos`.
    function _put(bytes memory buf, uint256 pos, uint256 v) private pure {
        assembly ("memory-safe") {
            let p := add(add(buf, 0x20), shl(2, pos))
            mstore8(p, and(v, 0xff))
            mstore8(add(p, 1), and(shr(8, v), 0xff))
            mstore8(add(p, 2), and(shr(16, v), 0xff))
            mstore8(add(p, 3), and(shr(24, v), 0xff))
        }
    }

    function _word(bytes memory buf, uint256 k, uint256 v) private pure returns (uint256) {
        _put(buf, k, v);
        return k + 1;
    }

    function _field(bytes memory buf, uint256 k, uint256 pos, uint256 width) private pure returns (uint256) {
        _put(buf, k, pos);
        _put(buf, k + 1, width);
        return k + 2;
    }
}
