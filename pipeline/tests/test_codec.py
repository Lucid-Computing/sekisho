"""Unit tests for sekisho.codec, independent of the contract."""

from __future__ import annotations

import json
import struct

import pytest

from sekisho import codec
from sekisho.codec import ID_LIMIT, TEMPLATE_PATH, Features, Verdict

F = Features(1, 12, 345, 6789, 42, True)
GATE = "0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD"


def test_layout() -> None:
    t = codec.load_template()
    tokens, r, e = codec.request_tokens(31337, GATE, 7, F, Verdict.CLEAN)
    assert len(tokens) == t.T == 1024
    assert (r, e) == (t.P - 1, t.P + 1)
    assert tokens[t.P] == t.clean_id
    assert tokens[t.P + 1] == t.end_id
    d = t.digit_ids
    pos = {k: p for k, (p, _) in t.fields.items()}
    assert tokens[pos["tokenIndex"] : pos["tokenIndex"] + 2] == [d[0], d[1]]
    assert tokens[pos["amountBps"] : pos["amountBps"] + 5] == [d[0], d[0], d[0], d[1], d[2]]
    assert tokens[pos["count1h"] : pos["count1h"] + 4] == [d[0], d[0], d[4], d[2]]
    assert tokens[pos["newRecipient"]] == d[1]
    assert tokens[pos["chainId"] : pos["chainId"] + 20] == [d[0]] * 15 + [d[3], d[1], d[3], d[3], d[7]]
    hex_chars = "abcdefabcdefabcdefabcdefabcdefabcdefabcd"
    assert tokens[pos["gate"] : pos["gate"] + 40] == [t.hex_ids[int(c, 16)] for c in hex_chars]
    assert tokens[pos["withdrawalId"] + 19] == d[7]
    assert tokens[pos["withdrawalId"] + 20 :] == [t.filler_id] * (t.T - pos["withdrawalId"] - 20)
    assert tokens[pos["tokenName"] : pos["tokenName"] + 2] == list(t.token_names[1])
    # the domain separator starts right after the end token
    assert pos["chainId"] == t.P + 2
    assert pos["withdrawalId"] + 20 == t.P + 82


def test_suspicious_token() -> None:
    t = codec.load_template()
    tokens, _, _ = codec.request_tokens(1, GATE, 1, F, Verdict.SUSPICIOUS)
    assert tokens[t.P] == t.suspicious_id


def test_file_format() -> None:
    raw = codec.request_file_bytes(31337, GATE, 7, F, Verdict.CLEAN)
    assert len(raw) == 4104
    words = struct.unpack("<1026I", raw)
    tokens, r, e = codec.request_tokens(31337, GATE, 7, F, Verdict.CLEAN)
    assert list(words) == [*tokens, r, e]
    assert codec.request_hash(31337, GATE, 7, F, Verdict.CLEAN) == codec.keccak256(raw)
    assert codec.token_file_bytes() == b"\x00\x00\x00\x00"


def test_gate_forms_agree() -> None:
    a = codec.request_hash(1, GATE, 1, F, 1)
    assert a == codec.request_hash(1, GATE.lower(), 1, F, 1)
    assert a == codec.request_hash(1, int(GATE, 16), 1, F, 1)
    assert a == codec.request_hash(1, bytes.fromhex(GATE[2:]), 1, F, 1)


def test_template_hash_recorded() -> None:
    recorded = json.loads(TEMPLATE_PATH.read_text())["template_hash"]
    assert "0x" + codec.template_hash().hex() == recorded


def test_keccak_known_vector() -> None:
    assert codec.keccak256(b"").hex() == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"


def test_max_values_accepted() -> None:
    top = Features(1, 99_999, 99_999, 99_999, 9_999, True)
    codec.request_hash(ID_LIMIT - 1, (1 << 160) - 1, ID_LIMIT - 1, top, Verdict.CLEAN)


@pytest.mark.parametrize(
    ("args", "err"),
    [
        ((1, GATE, 1, F, 0), codec.InvalidVerdict),
        ((1, GATE, 1, F, 3), codec.InvalidVerdict),
        ((ID_LIMIT, GATE, 1, F, 1), codec.ChainIdTooLarge),
        ((-1, GATE, 1, F, 1), codec.ChainIdTooLarge),
        ((1, GATE, ID_LIMIT, F, 1), codec.WithdrawalIdTooLarge),
        ((1, GATE, 1, Features(100, 0, 0, 0, 0, False), 1), codec.FieldTooWide),
        ((1, GATE, 1, Features(0, 100_000, 0, 0, 0, False), 1), codec.FieldTooWide),
        ((1, GATE, 1, Features(0, 0, 100_000, 0, 0, False), 1), codec.FieldTooWide),
        ((1, GATE, 1, Features(0, 0, 0, 100_000, 0, False), 1), codec.FieldTooWide),
        ((1, GATE, 1, Features(0, 0, 0, 0, 10_000, False), 1), codec.FieldTooWide),
        ((1, GATE, 1, Features(2, 0, 0, 0, 0, False), 1), codec.UnknownTokenIndex),
        ((1, "0x1234", 1, F, 1), codec.CodecError),
    ],
)
def test_refusals(args: tuple[int, str, int, Features, int], err: type[Exception]) -> None:
    with pytest.raises(err):
        codec.request_tokens(*args)


def test_each_input_changes_hash() -> None:
    base = (5, GATE, 9, F, Verdict.CLEAN)
    h = codec.request_hash(*base)
    variants = [
        (5, GATE, 9, F, Verdict.SUSPICIOUS),
        (6, GATE, 9, F, Verdict.CLEAN),
        (5, "0x" + "ab" * 20, 9, F, Verdict.CLEAN),
        (5, GATE, 10, F, Verdict.CLEAN),
        (5, GATE, 9, Features(0, 12, 345, 6789, 42, True), Verdict.CLEAN),
        (5, GATE, 9, Features(1, 13, 345, 6789, 42, True), Verdict.CLEAN),
        (5, GATE, 9, Features(1, 12, 346, 6789, 42, True), Verdict.CLEAN),
        (5, GATE, 9, Features(1, 12, 345, 6788, 42, True), Verdict.CLEAN),
        (5, GATE, 9, Features(1, 12, 345, 6789, 43, True), Verdict.CLEAN),
        (5, GATE, 9, Features(1, 12, 345, 6789, 42, False), Verdict.CLEAN),
    ]
    hashes = {codec.request_hash(*v) for v in variants}
    assert h not in hashes
    assert len(hashes) == len(variants)


def test_features_json_round_trip() -> None:
    assert Features.from_json(F.to_json()) == F
