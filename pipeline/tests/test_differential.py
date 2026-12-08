"""Differential test: PromptCodec.sol and sekisho.codec build the same request. SPEC § 7, Codec row.

10,000 seeded random cases plus edge cases. Request hashes are compared for every case, full token
arrays and r, e for the first FULL_TOKEN_CASES cases and every edge case, and full request file
bytes for a sample. Refusals are compared by custom error.
"""

from __future__ import annotations

import random

import pytest
from conftest import ARGS_SIG, Rpc, selector

from sekisho import codec
from sekisho.codec import ID_LIMIT, Features

N_CASES = 10_000
FULL_TOKEN_CASES = 500
FILE_CASES = 50
SEED = 20261204

Case = tuple[int, int, int, Features, int]


def _encode_args(case: Case) -> bytes:
    chain_id, gate, wid, f, verdict = case
    words = [chain_id, gate, wid, *(int(x) for x in f.as_tuple()), verdict]
    return b"".join(w.to_bytes(32, "big") for w in words)


SEL_HASH = selector(f"requestHash{ARGS_SIG}")
SEL_TOKENS = selector(f"requestTokens{ARGS_SIG}")
SEL_FILE = selector(f"requestFile{ARGS_SIG}")


def _pick(rng: random.Random, limit: int) -> int:
    """Random value below limit, biased towards edges and short numbers."""
    k = rng.random()
    if k < 0.1:
        return 0
    if k < 0.2:
        return limit - 1
    if k < 0.5:
        return rng.randrange(min(limit, 10 ** rng.randint(1, len(str(limit)) - 1)))
    return rng.randrange(limit)


def _random_case(rng: random.Random) -> Case:
    k = rng.random()
    if k < 0.2:
        chain_id = rng.choice([1, 31337, 11155111, 8453, 42161])
    elif k < 0.6:
        chain_id = rng.randrange(1 << 64)
    else:
        chain_id = _pick(rng, ID_LIMIT)
    gate = rng.getrandbits(160) if rng.random() < 0.9 else rng.choice([0, (1 << 160) - 1])
    wid = _pick(rng, ID_LIMIT) if rng.random() < 0.5 else rng.randrange(1 << 64)
    f = Features(
        token_index=rng.randrange(2),
        amount_bps=_pick(rng, 100_000),
        outflow_1h_bps=_pick(rng, 100_000),
        outflow_24h_bps=_pick(rng, 100_000),
        count_1h=_pick(rng, 10_000),
        new_recipient=rng.random() < 0.5,
    )
    return chain_id, gate, wid, f, rng.choice([1, 2])


def _edge_cases() -> list[Case]:
    zero = Features(0, 0, 0, 0, 0, False)
    top = Features(1, 99_999, 99_999, 99_999, 9_999, True)
    out: list[Case] = []
    for v in (1, 2):
        out += [
            (0, 0, 0, zero, v),
            (ID_LIMIT - 1, (1 << 160) - 1, ID_LIMIT - 1, top, v),
            (ID_LIMIT - 1, 0, 0, zero, v),
            (0, 0, ID_LIMIT - 1, zero, v),
            (31337, 0xABCDEF0123456789ABCDEF0123456789ABCDEF01, 1, top, v),
            ((1 << 64) - 1, 1, (1 << 64) - 1, Features(0, 1, 10, 100, 1000, True), v),
        ]
    return out


def _cases() -> list[Case]:
    rng = random.Random(SEED)
    return _edge_cases() + [_random_case(rng) for _ in range(N_CASES)]


def _ok(resp: dict[str, object]) -> bytes:
    assert "error" not in resp, resp
    return bytes.fromhex(str(resp["result"])[2:])


def test_template_hash_matches(codec_rpc: Rpc) -> None:
    out = codec_rpc.eth_calls([selector("templateHash()")])
    assert _ok(out[0]) == codec.template_hash()


def test_request_hash_all_cases(codec_rpc: Rpc) -> None:
    cases = _cases()
    assert len(cases) >= N_CASES
    out = codec_rpc.eth_calls([SEL_HASH + _encode_args(c) for c in cases])
    mismatches = [
        (i, c) for i, (c, r) in enumerate(zip(cases, out, strict=True)) if _ok(r) != codec.request_hash(*c)
    ]
    assert not mismatches, mismatches[:5]


def test_request_tokens_full_arrays(codec_rpc: Rpc) -> None:
    edges = _edge_cases()
    cases = _cases()[: len(edges) + FULL_TOKEN_CASES]
    out = codec_rpc.eth_calls([SEL_TOKENS + _encode_args(c) for c in cases])
    t = codec.load_template()
    for c, r in zip(cases, out, strict=True):
        data = _ok(r)
        words = [int.from_bytes(data[i : i + 32], "big") for i in range(0, len(data), 32)]
        offset, r_, e_ = words[0], words[1], words[2]
        assert offset == 0x60
        n = words[3]
        assert n == t.T
        tokens, r_py, e_py = codec.request_tokens(*c)
        assert words[4 : 4 + n] == tokens
        assert (r_, e_) == (r_py, e_py) == (t.P - 1, t.P + 1)


def test_request_file_bytes(codec_rpc: Rpc) -> None:
    cases = _cases()[:FILE_CASES]
    out = codec_rpc.eth_calls([SEL_FILE + _encode_args(c) for c in cases])
    for c, r in zip(cases, out, strict=True):
        data = _ok(r)
        length = int.from_bytes(data[32:64], "big")
        assert length == 4104
        assert data[64 : 64 + length] == codec.request_file_bytes(*c)


ERRORS: dict[type[codec.CodecError], bytes] = {
    codec.InvalidVerdict: selector("InvalidVerdict()"),
    codec.ChainIdTooLarge: selector("ChainIdTooLarge(uint256)"),
    codec.WithdrawalIdTooLarge: selector("WithdrawalIdTooLarge(uint256)"),
    codec.FieldTooWide: selector("FieldTooWide(uint8,uint256)"),
    codec.UnknownTokenIndex: selector("UnknownTokenIndex(uint16)"),
}

GOOD = Features(1, 12, 345, 6789, 42, True)
REFUSALS: list[tuple[Case, type[codec.CodecError]]] = [
    ((1, 1, 1, GOOD, 0), codec.InvalidVerdict),
    ((ID_LIMIT, 1, 1, GOOD, 1), codec.ChainIdTooLarge),
    ((1, 1, ID_LIMIT, GOOD, 1), codec.WithdrawalIdTooLarge),
    ((1, 1, 1, Features(100, 0, 0, 0, 0, False), 1), codec.FieldTooWide),
    ((1, 1, 1, Features(0, 100_000, 0, 0, 0, False), 1), codec.FieldTooWide),
    ((1, 1, 1, Features(0, 0, 100_000, 0, 0, False), 2), codec.FieldTooWide),
    ((1, 1, 1, Features(0, 0, 0, 100_000, 0, False), 2), codec.FieldTooWide),
    ((1, 1, 1, Features(0, 0, 0, 0, 10_000, False), 1), codec.FieldTooWide),
    ((1, 1, 1, Features(2, 0, 0, 0, 0, False), 1), codec.UnknownTokenIndex),
    # Several faults at once: both refuse with the first check, in the same order.
    ((ID_LIMIT, 1, ID_LIMIT, Features(2, 100_000, 0, 0, 0, False), 0), codec.InvalidVerdict),
    ((ID_LIMIT, 1, ID_LIMIT, Features(2, 100_000, 0, 0, 0, False), 1), codec.ChainIdTooLarge),
    ((1, 1, 1, Features(2, 100_000, 0, 0, 0, False), 1), codec.FieldTooWide),
]


@pytest.mark.parametrize(("case", "err"), REFUSALS)
def test_refusals_match(codec_rpc: Rpc, case: Case, err: type[codec.CodecError]) -> None:
    with pytest.raises(err):
        codec.request_hash(*case)
    for sel in (SEL_HASH, SEL_TOKENS):
        r = codec_rpc.eth_calls([sel + _encode_args(case)])[0]
        assert "error" in r, r
        data = str(r["error"].get("data", ""))
        assert data.startswith("0x" + ERRORS[err].hex()), r


def test_verdict_out_of_enum_refused(codec_rpc: Rpc) -> None:
    case: Case = (1, 1, 1, GOOD, 3)
    with pytest.raises(codec.InvalidVerdict):
        codec.request_hash(*case)
    r = codec_rpc.eth_calls([SEL_HASH + _encode_args(case)])[0]
    assert "error" in r
