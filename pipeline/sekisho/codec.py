"""Pure Python mirror of `contracts/src/gate/PromptCodec.sol`. SPEC § 2.3.

The codec places token ids directly; it never tokenizes text. All template data comes from
`fixtures/template/template.json`, which `sekisho.template_gen` generates from the pinned
tokenizer. The contract embeds the same data as constants. A differential test checks that both
build the same tokens and the same request hash.

Request layout A, at T = 1024:

    positions 0 .. P-1   prompt: template tokens, with the feature fields written as digit tokens
    position  P          verdict token (CLEAN or SUSPICIOUS word)
    position  P+1        end token
    positions P+2 ..     domain separator: chainId (20 digits), gate (40 hex), withdrawalId (20 digits)
    then                 filler token up to T
    r = P-1, e = P+1

The request file is the T token ids, then r, then e, each a uint32 little-endian word.
"""

from __future__ import annotations

import json
import struct
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import IntEnum
from functools import cache
from pathlib import Path
from typing import Any

from Crypto.Hash import keccak

REPO_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_PATH = REPO_ROOT / "fixtures" / "template" / "template.json"
VOCAB_PATH = REPO_ROOT / "fixtures" / "template" / "vocab_subset.json"

TEMPLATE_TAG = b"sekisho.template.v1"

# Order of the field descriptors in the canonical template encoding. Do not reorder.
FIELD_ORDER: tuple[str, ...] = (
    "tokenName",
    "tokenIndex",
    "amountBps",
    "outflow1hBps",
    "outflow24hBps",
    "count1h",
    "newRecipient",
    "chainId",
    "gate",
    "withdrawalId",
)

# Width in digit tokens of each decimal feature field (SPEC § 2.3).
FEATURE_WIDTHS: dict[str, int] = {
    "tokenIndex": 2,
    "amountBps": 5,
    "outflow1hBps": 5,
    "outflow24hBps": 5,
    "count1h": 4,
    "newRecipient": 1,
}
DOMAIN_WIDTHS: dict[str, int] = {"chainId": 20, "gate": 40, "withdrawalId": 20}
DOMAIN_LEN = 80
ID_LIMIT = 10**20


class CodecError(ValueError):
    """Base class for inputs the codec refuses. Each subclass mirrors a custom error in Solidity."""


class InvalidVerdict(CodecError):
    """Verdict.None, or a value outside the enum."""


class ChainIdTooLarge(CodecError):
    """chainId >= 10^20: it does not fit 20 decimal digits."""


class WithdrawalIdTooLarge(CodecError):
    """withdrawalId >= 10^20: it does not fit 20 decimal digits."""


class FieldTooWide(CodecError):
    """A feature value does not fit its fixed decimal width."""


class UnknownTokenIndex(CodecError):
    """tokenIndex has no token name in the template."""


class UnknownToken(CodecError):
    """A token id is not in vocab_subset.json."""


class Verdict(IntEnum):
    """Mirror of `Verdict` in SekishoTypes.sol."""

    NONE = 0
    CLEAN = 1
    SUSPICIOUS = 2


@dataclass(frozen=True)
class Features:
    """Mirror of `Features` in SekishoTypes.sol. Field order matches the Solidity struct."""

    token_index: int
    amount_bps: int
    outflow_1h_bps: int
    outflow_24h_bps: int
    count_1h: int
    new_recipient: bool

    def values(self) -> dict[str, int]:
        """Feature values keyed by their Solidity field name."""
        return {
            "tokenIndex": self.token_index,
            "amountBps": self.amount_bps,
            "outflow1hBps": self.outflow_1h_bps,
            "outflow24hBps": self.outflow_24h_bps,
            "count1h": self.count_1h,
            "newRecipient": int(self.new_recipient),
        }

    def as_tuple(self) -> tuple[int, int, int, int, int, bool]:
        """The struct as an ABI tuple, in Solidity field order."""
        return (
            self.token_index,
            self.amount_bps,
            self.outflow_1h_bps,
            self.outflow_24h_bps,
            self.count_1h,
            self.new_recipient,
        )

    def to_json(self) -> dict[str, int | bool]:
        """JSON form with Solidity field names."""
        out: dict[str, int | bool] = dict(self.values())
        out["newRecipient"] = self.new_recipient
        return out

    @staticmethod
    def from_json(d: Mapping[str, Any]) -> Features:
        """Inverse of to_json."""
        return Features(
            token_index=int(d["tokenIndex"]),
            amount_bps=int(d["amountBps"]),
            outflow_1h_bps=int(d["outflow1hBps"]),
            outflow_24h_bps=int(d["outflow24hBps"]),
            count_1h=int(d["count1h"]),
            new_recipient=bool(d["newRecipient"]),
        )


@dataclass(frozen=True)
class Template:
    """The template data both codecs embed."""

    T: int
    P: int
    r: int
    e: int
    prompt_ids: tuple[int, ...]
    clean_id: int
    suspicious_id: int
    end_id: int
    filler_id: int
    digit_ids: tuple[int, ...]
    hex_ids: tuple[int, ...]
    token_names: tuple[tuple[int, ...], ...]
    fields: dict[str, tuple[int, int]]  # name -> (position, width in tokens)

    @staticmethod
    def from_json(d: Mapping[str, Any]) -> Template:
        """Build from the dict stored in template.json."""
        return Template(
            T=int(d["T"]),
            P=int(d["P"]),
            r=int(d["r"]),
            e=int(d["e"]),
            prompt_ids=tuple(int(x) for x in d["prompt_ids"]),
            clean_id=int(d["verdict_ids"]["CLEAN"]),
            suspicious_id=int(d["verdict_ids"]["SUSPICIOUS"]),
            end_id=int(d["end_id"]),
            filler_id=int(d["filler_id"]),
            digit_ids=tuple(int(x) for x in d["digit_ids"]),
            hex_ids=tuple(int(x) for x in d["hex_ids"]),
            token_names=tuple(tuple(int(x) for x in n["ids"]) for n in d["token_names"]),
            fields={f["name"]: (int(f["position"]), int(f["width"])) for f in d["fields"]},
        )

    @property
    def name_len(self) -> int:
        """Token count of every token name."""
        return len(self.token_names[0])

    def canonical_bytes(self) -> bytes:
        """The canonical template encoding hashed by `templateHash` (fixtures/template/README.md)."""
        words: list[int] = [
            self.T,
            self.P,
            self.r,
            self.e,
            self.clean_id,
            self.suspicious_id,
            self.end_id,
            self.filler_id,
            *self.digit_ids,
            *self.hex_ids,
            len(self.token_names),
            self.name_len,
        ]
        for name in self.token_names:
            words.extend(name)
        words.append(len(FIELD_ORDER))
        for f in FIELD_ORDER:
            pos, width = self.fields[f]
            words.extend((pos, width))
        words.extend(self.prompt_ids)
        return TEMPLATE_TAG + struct.pack(f"<{len(words)}I", *words)


def keccak256(data: bytes) -> bytes:
    """Ethereum keccak256."""
    h = keccak.new(digest_bits=256)
    h.update(data)
    return h.digest()


@cache
def load_template(path: Path = TEMPLATE_PATH) -> Template:
    """Load and cache template.json."""
    return Template.from_json(json.loads(path.read_text()))


@cache
def load_vocab(path: Path = VOCAB_PATH) -> dict[int, str]:
    """Load and cache vocab_subset.json as id -> decoded string."""
    raw: dict[str, str] = json.loads(path.read_text())["tokens"]
    return {int(k): v for k, v in raw.items()}


def _gate_int(gate: str | int | bytes) -> int:
    if isinstance(gate, int):
        value = gate
    elif isinstance(gate, bytes):
        if len(gate) != 20:
            raise CodecError("gate must be 20 bytes")
        value = int.from_bytes(gate, "big")
    else:
        s = gate.lower().removeprefix("0x")
        if len(s) != 40:
            raise CodecError("gate must be 40 hex characters")
        value = int(s, 16)
    if not 0 <= value < 1 << 160:
        raise CodecError("gate out of range")
    return value


def _put_digits(tokens: list[int], t: Template, pos: int, width: int, value: int) -> None:
    for i in range(width - 1, -1, -1):
        tokens[pos + i] = t.digit_ids[value % 10]
        value //= 10


def request_tokens(
    chain_id: int,
    gate: str | int | bytes,
    withdrawal_id: int,
    features: Features,
    verdict: Verdict | int,
    template: Template | None = None,
) -> tuple[list[int], int, int]:
    """The T token ids of the request and its range (r, e). Mirrors `PromptCodec.requestTokens`."""
    t = template or load_template()
    try:
        v = Verdict(verdict)
    except ValueError as err:
        raise InvalidVerdict(str(verdict)) from err
    if v == Verdict.NONE:
        raise InvalidVerdict("Verdict.None")
    if not 0 <= chain_id < ID_LIMIT:
        raise ChainIdTooLarge(str(chain_id))
    if not 0 <= withdrawal_id < ID_LIMIT:
        raise WithdrawalIdTooLarge(str(withdrawal_id))
    values = features.values()
    for name, width in FEATURE_WIDTHS.items():
        if not 0 <= values[name] < 10**width:
            raise FieldTooWide(f"{name}={values[name]}")
    if features.token_index >= len(t.token_names):
        raise UnknownTokenIndex(str(features.token_index))
    gate_value = _gate_int(gate)

    tokens = list(t.prompt_ids) + [t.filler_id] * (t.T - t.P)
    name_pos, _ = t.fields["tokenName"]
    for i, tid in enumerate(t.token_names[features.token_index]):
        tokens[name_pos + i] = tid
    for name, width in FEATURE_WIDTHS.items():
        _put_digits(tokens, t, t.fields[name][0], width, values[name])
    tokens[t.P] = t.clean_id if v == Verdict.CLEAN else t.suspicious_id
    tokens[t.P + 1] = t.end_id
    _put_digits(tokens, t, t.fields["chainId"][0], 20, chain_id)
    gate_pos = t.fields["gate"][0]
    for i in range(40):
        tokens[gate_pos + i] = t.hex_ids[(gate_value >> (4 * (39 - i))) & 0xF]
    _put_digits(tokens, t, t.fields["withdrawalId"][0], 20, withdrawal_id)
    return tokens, t.r, t.e


def request_file_bytes(
    chain_id: int,
    gate: str | int | bytes,
    withdrawal_id: int,
    features: Features,
    verdict: Verdict | int,
    template: Template | None = None,
) -> bytes:
    """The exact FlashProve request file: T tokens, r, e, each uint32 little-endian."""
    tokens, r, e = request_tokens(chain_id, gate, withdrawal_id, features, verdict, template)
    return struct.pack(f"<{len(tokens) + 2}I", *tokens, r, e)


def request_hash(
    chain_id: int,
    gate: str | int | bytes,
    withdrawal_id: int,
    features: Features,
    verdict: Verdict | int,
    template: Template | None = None,
) -> bytes:
    """keccak256 of the request file. Mirrors `PromptCodec.requestHash`."""
    return keccak256(request_file_bytes(chain_id, gate, withdrawal_id, features, verdict, template))


def token_file_bytes() -> bytes:
    """The FlashProve token file for layout A: y = 0, since e < T."""
    return bytes(4)


def template_hash(template: Template | None = None) -> bytes:
    """keccak256 of the canonical template encoding. Mirrors `PromptCodec.templateHash`."""
    t = template or load_template()
    return keccak256(t.canonical_bytes())


def decode(tokens: Sequence[int], vocab: Mapping[int, str] | None = None) -> str:
    """Render token ids to text with vocab_subset.json, as the web Inspector does."""
    v = vocab if vocab is not None else load_vocab()
    try:
        return "".join(v[tid] for tid in tokens)
    except KeyError as err:
        raise UnknownToken(str(err)) from err
