// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {Features, Verdict} from "../../src/gate/SekishoTypes.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {PromptTemplate as PT} from "../../src/gate/PromptTemplate.sol";
import {CodecVectors as V} from "./CodecVectors.sol";

/// @notice Unit tests for PromptCodec. The differential test against the Python mirror lives in
///         pipeline/tests/test_differential.py and runs in `make pipeline`.
contract PromptCodecTest is Test {
    PromptCodec internal codec;

    uint32 internal constant BOS = 200000;

    function setUp() public {
        codec = new PromptCodec();
    }

    function _f() internal pure returns (Features memory) {
        return Features({
            tokenIndex: 1, amountBps: 12, outflow1hBps: 345, outflow24hBps: 6789, count1h: 42, newRecipient: true
        });
    }

    // --- Conformance with the Python mirror -------------------------------------------------------

    function test_TemplateHashMatchesPython() public view {
        assertEq(codec.templateHash(), V.TEMPLATE_HASH);
        assertEq(keccak256(codec.canonicalTemplate()), V.TEMPLATE_HASH);
    }

    function test_D1HashesMatchPython() public view {
        Features memory f = V.d1Features();
        assertEq(codec.requestHash(V.CHAIN_ID, V.GATE, V.D1_ID, f, Verdict.Clean), V.D1_HASH_CLEAN);
        assertEq(codec.requestHash(V.CHAIN_ID, V.GATE, V.D1_ID, f, Verdict.Suspicious), V.D1_HASH_SUSPICIOUS);
    }

    function test_D2HashesMatchPython() public view {
        Features memory f = V.d2Features();
        assertEq(codec.requestHash(V.CHAIN_ID, V.GATE, V.D2_ID, f, Verdict.Clean), V.D2_HASH_CLEAN);
        assertEq(codec.requestHash(V.CHAIN_ID, V.GATE, V.D2_ID, f, Verdict.Suspicious), V.D2_HASH_SUSPICIOUS);
    }

    // --- Layout --------------------------------------------------------------------------------------

    function test_Layout() public view {
        (uint32[] memory t, uint32 r, uint32 e) =
            codec.requestTokens(31337, address(0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD), 7, _f(), Verdict.Clean);
        assertEq(t.length, PT.T);
        assertEq(r, PT.P - 1);
        assertEq(e, PT.P + 1);
        assertEq(t[0], BOS);
        assertEq(t[PT.P], PT.CLEAN_ID);
        assertEq(t[PT.P + 1], PT.END_ID);
        // tokenIndex 1 -> "01", newRecipient -> "1"
        assertEq(t[PT.POS_TOKEN_INDEX], PT.DIGIT_BASE);
        assertEq(t[PT.POS_TOKEN_INDEX + 1], PT.DIGIT_BASE + 1);
        assertEq(t[PT.POS_NEW_RECIPIENT], PT.DIGIT_BASE + 1);
        // amountBps 12 -> "00012"
        assertEq(t[PT.POS_AMOUNT_BPS + 3], PT.DIGIT_BASE + 1);
        assertEq(t[PT.POS_AMOUNT_BPS + 4], PT.DIGIT_BASE + 2);
        // chainId 31337, last digit 7; withdrawalId 7
        assertEq(t[PT.POS_CHAIN_ID + 19], PT.DIGIT_BASE + 7);
        assertEq(t[PT.POS_CHAIN_ID], PT.DIGIT_BASE);
        assertEq(t[PT.POS_WITHDRAWAL_ID + 19], PT.DIGIT_BASE + 7);
        // gate starts with "ab", ends with "cd"
        assertEq(t[PT.POS_GATE], PT.HEX_ALPHA_BASE);
        assertEq(t[PT.POS_GATE + 1], PT.HEX_ALPHA_BASE + 1);
        assertEq(t[PT.POS_GATE + 39], PT.HEX_ALPHA_BASE + 3);
        // filler after the domain separator
        assertEq(t[PT.POS_WITHDRAWAL_ID + 20], PT.FILLER_ID);
        assertEq(t[PT.T - 1], PT.FILLER_ID);

        (uint32[] memory s,,) =
            codec.requestTokens(31337, address(0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD), 7, _f(), Verdict.Suspicious);
        assertEq(s[PT.P], PT.SUSPICIOUS_ID);
    }

    function test_FileMatchesTokensAndHash() public view {
        address gate = address(0x1234567890AbcdEF1234567890aBcdef12345678);
        bytes memory file = codec.requestFile(1, gate, 2, _f(), Verdict.Suspicious);
        assertEq(file.length, 4 * (PT.T + 2));
        assertEq(file.length, codec.FILE_LEN());
        (uint32[] memory t, uint32 r, uint32 e) = codec.requestTokens(1, gate, 2, _f(), Verdict.Suspicious);
        for (uint256 i; i < PT.T; ++i) {
            assertEq(_le(file, i), t[i]);
        }
        assertEq(_le(file, PT.T), r);
        assertEq(_le(file, PT.T + 1), e);
        assertEq(keccak256(file), codec.requestHash(1, gate, 2, _f(), Verdict.Suspicious));
    }

    function _le(bytes memory b, uint256 i) internal pure returns (uint32) {
        uint256 o = 4 * i;
        return uint32(uint8(b[o])) | (uint32(uint8(b[o + 1])) << 8) | (uint32(uint8(b[o + 2])) << 16)
            | (uint32(uint8(b[o + 3])) << 24);
    }

    function test_MaxValuesAccepted() public view {
        Features memory f = Features({
            tokenIndex: uint16(PT.NAME_COUNT - 1),
            amountBps: 99_999,
            outflow1hBps: 99_999,
            outflow24hBps: 99_999,
            count1h: 9_999,
            newRecipient: true
        });
        codec.requestHash(1e20 - 1, address(type(uint160).max), 1e20 - 1, f, Verdict.Clean);
    }

    // --- Refusals -------------------------------------------------------------------------------------

    function test_RevertWhen_VerdictNone() public {
        vm.expectRevert(PromptCodec.InvalidVerdict.selector);
        codec.requestHash(1, address(1), 1, _f(), Verdict.None);
        vm.expectRevert(PromptCodec.InvalidVerdict.selector);
        codec.requestTokens(1, address(1), 1, _f(), Verdict.None);
    }

    function test_RevertWhen_ChainIdTooLarge() public {
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.ChainIdTooLarge.selector, 1e20));
        codec.requestHash(1e20, address(1), 1, _f(), Verdict.Clean);
    }

    function test_RevertWhen_WithdrawalIdTooLarge() public {
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.WithdrawalIdTooLarge.selector, 1e20));
        codec.requestHash(1, address(1), 1e20, _f(), Verdict.Clean);
    }

    function test_RevertWhen_FieldTooWide() public {
        Features memory f = _f();
        f.tokenIndex = 100;
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.FieldTooWide.selector, uint8(1), uint256(100)));
        codec.requestHash(1, address(1), 1, f, Verdict.Clean);

        f = _f();
        f.amountBps = 100_000;
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.FieldTooWide.selector, uint8(2), uint256(100_000)));
        codec.requestHash(1, address(1), 1, f, Verdict.Clean);

        f = _f();
        f.outflow1hBps = 100_000;
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.FieldTooWide.selector, uint8(3), uint256(100_000)));
        codec.requestHash(1, address(1), 1, f, Verdict.Clean);

        f = _f();
        f.outflow24hBps = 100_000;
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.FieldTooWide.selector, uint8(4), uint256(100_000)));
        codec.requestHash(1, address(1), 1, f, Verdict.Clean);

        f = _f();
        f.count1h = 10_000;
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.FieldTooWide.selector, uint8(5), uint256(10_000)));
        codec.requestHash(1, address(1), 1, f, Verdict.Clean);
    }

    function test_RevertWhen_UnknownTokenIndex() public {
        Features memory f = _f();
        f.tokenIndex = uint16(PT.NAME_COUNT);
        vm.expectRevert(abi.encodeWithSelector(PromptCodec.UnknownTokenIndex.selector, uint16(PT.NAME_COUNT)));
        codec.requestHash(1, address(1), 1, f, Verdict.Clean);
    }

    // --- Every input reaches the hash (codec side of the SPEC § 9 negative controls) --------------------

    function test_EachInputChangesHash() public view {
        address g = address(0xBEEF);
        Features memory f = _f();
        bytes32 h = codec.requestHash(5, g, 9, f, Verdict.Clean);
        assertTrue(h != codec.requestHash(5, g, 9, f, Verdict.Suspicious), "verdict");
        assertTrue(h != codec.requestHash(6, g, 9, f, Verdict.Clean), "chainId");
        assertTrue(h != codec.requestHash(5, address(0xBEEE), 9, f, Verdict.Clean), "gate");
        assertTrue(h != codec.requestHash(5, g, 10, f, Verdict.Clean), "withdrawalId");
        Features memory f2 = _f();
        f2.tokenIndex = 0;
        assertTrue(h != codec.requestHash(5, g, 9, f2, Verdict.Clean), "tokenIndex");
        f2 = _f();
        f2.amountBps += 1;
        assertTrue(h != codec.requestHash(5, g, 9, f2, Verdict.Clean), "amountBps");
        f2 = _f();
        f2.outflow1hBps += 1;
        assertTrue(h != codec.requestHash(5, g, 9, f2, Verdict.Clean), "outflow1hBps");
        f2 = _f();
        f2.outflow24hBps += 1;
        assertTrue(h != codec.requestHash(5, g, 9, f2, Verdict.Clean), "outflow24hBps");
        f2 = _f();
        f2.count1h += 1;
        assertTrue(h != codec.requestHash(5, g, 9, f2, Verdict.Clean), "count1h");
        f2 = _f();
        f2.newRecipient = false;
        assertTrue(h != codec.requestHash(5, g, 9, f2, Verdict.Clean), "newRecipient");
    }

    function testFuzz_HashIsKeccakOfFile(
        uint64 chainId,
        address gate,
        uint64 withdrawalId,
        uint16 amountSeed,
        uint8 countSeed,
        bool clean
    ) public view {
        Features memory f = Features({
            tokenIndex: uint16(amountSeed % PT.NAME_COUNT),
            amountBps: uint32(amountSeed) % 100_000,
            outflow1hBps: uint32(amountSeed) * 3 % 100_000,
            outflow24hBps: uint32(amountSeed) * 7 % 100_000,
            count1h: uint16(countSeed),
            newRecipient: clean
        });
        Verdict v = clean ? Verdict.Clean : Verdict.Suspicious;
        bytes memory file = codec.requestFile(chainId, gate, withdrawalId, f, v);
        assertEq(keccak256(file), codec.requestHash(chainId, gate, withdrawalId, f, v));
    }

    // --- Gas -------------------------------------------------------------------------------------------

    function test_GasRequestHash() public view {
        Features memory f = V.d2Features();
        uint256 g = gasleft();
        codec.requestHash(V.CHAIN_ID, V.GATE, V.D2_ID, f, Verdict.Suspicious);
        uint256 used = g - gasleft();
        console.log("requestHash gas (external call, warm codec):", used);
        assertLt(used, 100_000);
    }

    function test_GasRequestTokens() public view {
        Features memory f = V.d2Features();
        uint256 g = gasleft();
        codec.requestTokens(V.CHAIN_ID, V.GATE, V.D2_ID, f, Verdict.Suspicious);
        uint256 used = g - gasleft();
        console.log("requestTokens gas (external call, warm codec):", used);
    }
}
