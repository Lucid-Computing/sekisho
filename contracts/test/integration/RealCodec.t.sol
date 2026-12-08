// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {BindingsTest} from "../bindings/Bindings.t.sol";
import {SekishoGateTest} from "../unit/SekishoGate.t.sol";
import {InvariantsTest} from "../invariant/Invariants.t.sol";
import {IPromptCodec} from "../../src/gate/IPromptCodec.sol";
import {PromptCodec} from "../../src/gate/PromptCodec.sol";
import {PromptTemplate as PT} from "../../src/gate/PromptTemplate.sol";
import {Features, Verdict} from "../../src/gate/SekishoTypes.sol";
import {OneTokenCodec} from "../utils/OneTokenCodec.sol";
import {CodecVectors} from "../codec/CodecVectors.sol";

/// @notice The whole gate unit suite, run again with the real PromptCodec instead of StubCodec.
contract RealCodecGateTest is SekishoGateTest {
    function _newCodec() internal override returns (IPromptCodec) {
        return new PromptCodec();
    }
}

/// @notice Invariants S1 to S6 with the real PromptCodec in epoch 0 (later epochs from the handler use StubCodec).
/// Fewer runs than InvariantsTest, since each verdict builds a real 4,104-byte request.
/// forge-config: default.invariant.runs = 32
contract RealCodecInvariantsTest is InvariantsTest {
    function _newCodec() internal override returns (IPromptCodec) {
        return new PromptCodec();
    }
}

/// @notice Every binding control of BindingsTest against the real PromptCodec, plus the controls only the real
/// codec can show at token level: one field digit, one template token, the verdict token and the domain
/// separator each change the request the gate binds, and a proof of the original request is refused.
contract RealCodecBindingsTest is BindingsTest {
    PromptCodec internal real;

    function _newCodec() internal override returns (IPromptCodec) {
        real = new PromptCodec();
        return real;
    }

    // ------------------------------------------------------------ helpers

    function _tokens(IPromptCodec c, uint256 chainId, address g, uint256 wid, Features memory feat, Verdict v)
        internal
        view
        returns (uint32[] memory t)
    {
        (t,,) = c.requestTokens(chainId, g, wid, feat, v);
    }

    /// @dev Positions where `a` and `b` differ.
    function _diff(uint32[] memory a, uint32[] memory b) internal pure returns (uint256[] memory out) {
        assertEq(a.length, b.length);
        uint256 n;
        for (uint256 i; i < a.length; ++i) {
            if (a[i] != b[i]) ++n;
        }
        out = new uint256[](n);
        n = 0;
        for (uint256 i; i < a.length; ++i) {
            if (a[i] != b[i]) out[n++] = i;
        }
    }

    function _honestTokens(Verdict v) internal view returns (uint32[] memory) {
        return _tokens(real, block.chainid, address(gate), id, f, v);
    }

    // ------------------------------------------------------------ the gate uses the codec as specified

    function test_real_codecIsTheRealOne() public view {
        assertEq(real.templateHash(), CodecVectors.TEMPLATE_HASH);
        assertEq(config.epoch(0).templateHash, CodecVectors.TEMPLATE_HASH);
        assertEq(address(config.epoch(0).codec), address(real));
    }

    /// @dev requestOf is the codec's tokens for the stored features, this chain, this gate and this id.
    function test_real_requestOfEqualsCodecTokens() public {
        _deposit(usdc, 2_000_000e6);
        uint256 id2 = _queue(usdc, 12_345e6, bob);
        uint256[2] memory ids = [id, id2];
        for (uint256 k; k < 2; ++k) {
            Features memory wf = gate.featuresOf(ids[k]);
            for (uint8 v = 1; v <= 2; ++v) {
                (uint32[] memory want, uint32 r, uint32 e) =
                    real.requestTokens(block.chainid, address(gate), ids[k], wf, Verdict(v));
                uint32[] memory got = gate.requestOf(ids[k], Verdict(v));
                assertEq(got.length, PT.T);
                assertEq(keccak256(abi.encode(got)), keccak256(abi.encode(want)), "requestOf != codec tokens");
                assertEq(uint256(r), PT.P - 1);
                assertEq(uint256(e), PT.P + 1);
                assertEq(got[PT.P], v == 1 ? PT.CLEAN_ID : PT.SUSPICIOUS_ID, "verdict token at P");
                assertEq(got[PT.P + 1], PT.END_ID, "end token at P + 1");
            }
        }
        assertEq(gate.featuresOf(id2).tokenIndex, 1);
    }

    /// @dev requestHashOf hashes the exact request file; claimDigestOf is the SPEC § 2.5 digest of it.
    function test_real_claimDigestUsesCodecRequestHash() public view {
        for (uint8 v = 1; v <= 2; ++v) {
            bytes memory file = real.requestFile(block.chainid, address(gate), id, f, Verdict(v));
            assertEq(file.length, 4 * (PT.T + 2));
            bytes32 rh = real.requestHash(block.chainid, address(gate), id, f, Verdict(v));
            assertEq(rh, keccak256(file));
            assertEq(gate.requestHashOf(id, Verdict(v)), rh);
            assertEq(gate.claimDigestOf(id, Verdict(v)), _digest(MODEL_ID, CONFIG_HASH, rh, POLICY));
        }
    }

    // ------------------------------------------------------------ token-level negative controls

    /// @dev Each field changed by one in its last digit changes exactly one prompt token, and the proof of
    /// that request is refused. The honest proof is then accepted.
    function test_real_oneFieldDigitIsOneToken() public {
        uint32[] memory honest = _honestTokens(Verdict.Clean);
        uint256[6] memory slot = [
            PT.POS_TOKEN_INDEX + 1,
            PT.POS_AMOUNT_BPS + 4,
            PT.POS_OUTFLOW_1H_BPS + 4,
            PT.POS_OUTFLOW_24H_BPS + 4,
            PT.POS_COUNT_1H + 3,
            PT.POS_NEW_RECIPIENT
        ];
        for (uint256 field; field < 6; ++field) {
            Features memory t =
                Features(f.tokenIndex, f.amountBps, f.outflow1hBps, f.outflow24hBps, f.count1h, f.newRecipient);
            // Values here end in a digit below 9, so +1 changes one digit only (tokenIndex also changes
            // the token name, so it is checked separately below).
            if (field == 0) t.tokenIndex += 1;
            if (field == 1) t.amountBps += 1;
            if (field == 2) t.outflow1hBps += 1;
            if (field == 3) t.outflow24hBps += 1;
            if (field == 4) t.count1h += 1;
            if (field == 5) t.newRecipient = !t.newRecipient;
            uint256[] memory d = _diff(honest, _tokens(real, block.chainid, address(gate), id, t, Verdict.Clean));
            if (field == 0) {
                // The index digit and the 2-token name: ' WETH' -> ' USDC'.
                assertEq(d.length, 3, "tokenIndex: name (2) and digit (1)");
                assertEq(d[0], PT.POS_TOKEN_NAME);
                assertEq(d[2], slot[0]);
            } else {
                assertEq(d.length, 1, "exactly one token differs");
                assertEq(d[0], slot[field], "at the field's last digit");
            }
            _refused(
                Verdict.Clean,
                _digest(MODEL_ID, CONFIG_HASH, _rh(real, block.chainid, address(gate), id, t, Verdict.Clean), POLICY)
            );
        }
        _acceptedHonest(Verdict.Clean);
    }

    /// @dev A codec with exactly one template token changed: its request differs from the real one in that
    /// token only, so its request hash differs, and a proof bound to one is refused by a gate pinned to the
    /// other, in both directions. Checked at an early system-prompt token and at r = P - 1, the last prompt
    /// token inside the checked range.
    function test_real_oneTemplateToken() public {
        uint256[2] memory positions = [uint256(5), PT.P - 1];
        uint32[] memory honest = _honestTokens(Verdict.Clean);
        for (uint256 k; k < 2; ++k) {
            uint256 pos = positions[k];
            OneTokenCodec oneOff = new OneTokenCodec(real, pos, honest[pos] + 1);
            assertNotEq(oneOff.templateHash(), real.templateHash(), "template hash changes");

            uint256[] memory d = _diff(honest, _tokens(oneOff, block.chainid, address(gate), id, f, Verdict.Clean));
            assertEq(d.length, 1);
            assertEq(d[0], pos);

            // A proof of the one-token-off request is refused by the gate pinned to the real codec.
            bytes32 rhOff = _rh(oneOff, block.chainid, address(gate), id, f, Verdict.Clean);
            _refused(Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, rhOff, POLICY));

            // A gate pinned to the one-off codec refuses a proof of the real request for its own withdrawal.
            Stack memory s2 = deployStack(_epoch(oneOff, verifier));
            _deposit(s2.bridge, weth, 1000 ether);
            uint256 id2 = _queue(s2.bridge, weth, 10 ether, alice);
            Features memory f2 = s2.gate.featuresOf(id2);
            assertEq(keccak256(abi.encode(f2)), keccak256(abi.encode(f)), "same features");
            bytes32 rhReal = _rh(real, block.chainid, address(s2.gate), id2, f2, Verdict.Clean);
            _refused(s2.gate, verifier, id2, Verdict.Clean, _digest(MODEL_ID, CONFIG_HASH, rhReal, POLICY));
            // Positive control on that gate: its own request is accepted.
            _accepted(s2.gate, verifier, id2, Verdict.Clean, s2.gate.claimDigestOf(id2, Verdict.Clean));
        }
        _acceptedHonest(Verdict.Clean);
    }

    /// @dev The two verdicts differ in the token at P only.
    function test_real_verdictTokenIsOneToken() public {
        uint256[] memory d = _diff(_honestTokens(Verdict.Clean), _honestTokens(Verdict.Suspicious));
        assertEq(d.length, 1);
        assertEq(d[0], PT.P);
        _refused(Verdict.Suspicious, gate.claimDigestOf(id, Verdict.Clean));
        _acceptedHonest(Verdict.Suspicious);
    }

    /// @dev Withdrawal id, chain id and gate address change only domain-separator tokens, after the verdict,
    /// and each change makes the proof of the original request fail.
    function test_real_domainSeparatorTokensOnly() public {
        uint32[] memory honest = _honestTokens(Verdict.Clean);
        uint32[][3] memory others = [
            _tokens(real, block.chainid, address(gate), id + 1, f, Verdict.Clean),
            _tokens(real, 11155111, address(gate), id, f, Verdict.Clean),
            _tokens(real, block.chainid, address(uint160(address(gate)) ^ 1), id, f, Verdict.Clean)
        ];
        uint256[3] memory lo = [PT.POS_WITHDRAWAL_ID, PT.POS_CHAIN_ID, PT.POS_GATE];
        uint256[3] memory hi = [PT.POS_WITHDRAWAL_ID + 20, PT.POS_CHAIN_ID + 20, PT.POS_GATE + 40];
        for (uint256 k; k < 3; ++k) {
            uint256[] memory d = _diff(honest, others[k]);
            assertGt(d.length, 0);
            for (uint256 i; i < d.length; ++i) {
                assertGe(d[i], lo[k]);
                assertLt(d[i], hi[k]);
                assertGt(d[i], PT.P + 1, "after the verdict and end tokens");
            }
        }
        // The proofs the three changed requests would carry are refused here.
        _refused(
            Verdict.Clean,
            _digest(MODEL_ID, CONFIG_HASH, _rh(real, block.chainid, address(gate), id + 1, f, Verdict.Clean), POLICY)
        );
        _refused(
            Verdict.Clean,
            _digest(MODEL_ID, CONFIG_HASH, _rh(real, 11155111, address(gate), id, f, Verdict.Clean), POLICY)
        );
        _refused(
            Verdict.Clean,
            _digest(
                MODEL_ID,
                CONFIG_HASH,
                _rh(real, block.chainid, address(uint160(address(gate)) ^ 1), id, f, Verdict.Clean),
                POLICY
            )
        );
        _acceptedHonest(Verdict.Clean);
    }
}
