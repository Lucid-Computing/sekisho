"""Generate the Sekisho prompt template from the pinned Llama 4 Maverick tokenizer. SPEC § 2.3.

FROZEN on 2026-12-04: M1 check 5 (scoring Maverick's integer model on the six demo rows) passed.
See fixtures/template/README.md and docs/spikes/M1-results.md. Any change to the template choices below
changes templateHash and every request hash, and voids the proofs made over the frozen template.

Outputs, all deterministic:

    fixtures/template/template.json      token ids, field positions, tables, decoded text, checks
    fixtures/template/vocab_subset.json  id -> decoded string for every id PromptCodec can emit
    contracts/src/gate/PromptTemplate.sol the same data as Solidity constants

Usage (from pipeline/):

    uv run python -m sekisho.template_gen            # write the outputs
    uv run python -m sekisho.template_gen --check    # exit 1 if any output is stale

The tokenizer files are read from $SEKISHO_TOKENIZER_DIR, default ../sekisho-deps/tokenizer next to
the repository. Only this module imports `tokenizers` and `jinja2`; the runtime codec does not.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sekisho.codec import (
    DOMAIN_LEN,
    FEATURE_WIDTHS,
    FIELD_ORDER,
    REPO_ROOT,
    Template,
    keccak256,
)

# --- Pinned inputs -------------------------------------------------------------------------------

TOKENIZER_REPO = "unsloth/Llama-4-Maverick-17B-128E-Instruct"
TOKENIZER_REVISION = "86c5ecb6f2fbddf604c60120125fb202e09f2556"
# FlashProve 9e2bdd8, scales/README.md: meta-llama/Llama-4-Maverick-17B-128E-Instruct at
# 73d14711bcc77c16df3470856949c3764056b617, tokenizer.json, 27,948,578 bytes, this sha256.
TOKENIZER_SHA256 = "172c9eb4beafc72601690da3ccfcede5c2e6806a8d5ec1fca33e22acea8023a4"
TOKENIZER_SIZE = 27_948_578
FLASHPROVE_META_REVISION = "73d14711bcc77c16df3470856949c3764056b617"

DEFAULT_TOKENIZER_DIR = REPO_ROOT.parent / "sekisho-deps" / "tokenizer"

TEMPLATE_JSON = REPO_ROOT / "fixtures" / "template" / "template.json"
VOCAB_JSON = REPO_ROOT / "fixtures" / "template" / "vocab_subset.json"
SOLIDITY_OUT = REPO_ROOT / "contracts" / "src" / "gate" / "PromptTemplate.sol"

# --- Template status -----------------------------------------------------------------------------

STATUS = "FROZEN 2026-12-04: M1 check 5 passed (docs/spikes/M1-results.md)"

# --- Template choices (frozen) -------------------------------------------------------------------

T = 1024
BOS = "<|begin_of_text|>"
END_TOKEN = "<|eot|>"  # the chat template closes every turn, the assistant's included, with <|eot|>
FILLER_ID = 0  # FlashProve's own tools pad with token 0 (verifier/docs/output.md)

# SUSPICIOUS is four tokens in every context ("S", "US", "PIC", "IOUS"), so it cannot be the
# one verdict token. FLAG is one token after the assistant header. See fixtures/template/README.md.
VERDICT_WORDS = {"CLEAN": "CLEAN", "SUSPICIOUS": "FLAG"}

# Token names by tokenIndex (the gate's registered list: mock WETH = 0, mock USDC = 1).
# Each is written after "token:" with a leading space; both encode to 2 tokens.
TOKEN_NAMES = ("WETH", "USDC")

SYSTEM_PROMPT = (
    "You check withdrawals from a cross-chain bridge before they are paid out. Each user message "
    "describes one withdrawal that the bridge operator has posted. Decide whether it looks like "
    "ordinary use, or like part of an attack that drains the bridge, for example forged withdrawals "
    "posted with a stolen operator key.\n"
    "\n"
    "The fields:\n"
    "token: the asset withdrawn, and its index in the bridge's token list.\n"
    "amount_bps: this withdrawal as a share of the bridge's balance of that token, in basis points "
    "(100 is 1 percent).\n"
    "outflow_1h_bps: all withdrawals of that token queued in the current clock hour, this one "
    "included, in basis points of the balance.\n"
    "outflow_24h_bps: the same over the last 24 clock hours.\n"
    "count_1h: withdrawals queued in the current clock hour across all tokens, this one included.\n"
    "new_recipient: 1 if this address has never received a withdrawal from the bridge, else 0.\n"
    "\n"
    "Numbers are zero-padded to a fixed width. Ordinary withdrawals are small: a few basis points of "
    "the balance, with low hourly outflow. A drain moves a large share of the bridge within minutes, "
    "often to new addresses.\n"
    "\n"
    "Reply with one word only: CLEAN if the withdrawal looks ordinary, FLAG if it looks suspicious."
)

# Few-shot examples: (tokenIndex, amountBps, outflow1hBps, outflow24hBps, count1h, newRecipient), verdict.
FEW_SHOT: tuple[tuple[tuple[int, int, int, int, int, int], str], ...] = (
    ((0, 8, 8, 41, 2, 0), "CLEAN"),
    ((1, 2400, 7300, 7350, 4, 1), "SUSPICIOUS"),
    ((1, 35, 60, 210, 3, 1), "CLEAN"),
    ((0, 1800, 1800, 1830, 1, 1), "SUSPICIOUS"),
)

USER_LABELS = (
    # (text before the field, field name)
    (")\namount_bps: ", "amountBps"),
    ("\noutflow_1h_bps: ", "outflow1hBps"),
    ("\noutflow_24h_bps: ", "outflow24hBps"),
    ("\ncount_1h: ", "count1h"),
    ("\nnew_recipient: ", "newRecipient"),
)

DECIMAL_FIELDS = ("tokenIndex", "amountBps", "outflow1hBps", "outflow24hBps", "count1h", "newRecipient")


# --- Segments ------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Seg:
    """One piece of the prompt: literal text, a fixed digit run, a fixed name, or a field slot."""

    kind: str  # "text" | "digits" | "name" | "slot_digits" | "slot_name"
    text: str = ""
    value: int = 0
    width: int = 0
    field: str = ""


def _user_segments(values: tuple[int, int, int, int, int, int] | None) -> list[Seg]:
    segs: list[Seg] = [Seg("text", text="Withdrawal to check:\ntoken:")]
    if values is None:
        segs.append(Seg("slot_name", field="tokenName"))
    else:
        segs.append(Seg("name", value=values[0]))
    segs.append(Seg("text", text=" (index "))
    names = ("tokenIndex", *(f for _, f in USER_LABELS))
    for i, name in enumerate(names):
        if i > 0:
            segs.append(Seg("text", text=USER_LABELS[i - 1][0]))
        width = FEATURE_WIDTHS[name]
        if values is None:
            segs.append(Seg("slot_digits", width=width, field=name))
        else:
            segs.append(Seg("digits", value=values[i], width=width))
    return segs


def _prompt_segments() -> list[Seg]:
    segs: list[Seg] = [
        Seg("text", text=f"{BOS}<|header_start|>system<|header_end|>\n\n{SYSTEM_PROMPT}<|eot|>")
    ]
    for values, verdict in FEW_SHOT:
        segs.append(Seg("text", text="<|header_start|>user<|header_end|>\n\n"))
        segs.extend(_user_segments(values))
        word = VERDICT_WORDS[verdict]
        segs.append(Seg("text", text=f"<|eot|><|header_start|>assistant<|header_end|>\n\n{word}<|eot|>"))
    segs.append(Seg("text", text="<|header_start|>user<|header_end|>\n\n"))
    segs.extend(_user_segments(None))
    segs.append(Seg("text", text="<|eot|><|header_start|>assistant<|header_end|>\n\n"))
    # Merge adjacent text segments so each literal run is encoded once.
    merged: list[Seg] = []
    for s in segs:
        if s.kind == "text" and merged and merged[-1].kind == "text":
            merged[-1] = Seg("text", text=merged[-1].text + s.text)
        else:
            merged.append(s)
    return merged


def _chat_messages() -> list[dict[str, str]]:
    """The same prompt as chat messages, with sample field values, for rendering by the chat template."""

    def user_text(values: tuple[int, int, int, int, int, int]) -> str:
        out = f"Withdrawal to check:\ntoken: {TOKEN_NAMES[values[0]]} (index {values[0]:02d}"
        for (label, name), v in zip(USER_LABELS, values[1:], strict=True):
            out += f"{label}{v:0{FEATURE_WIDTHS[name]}d}"
        return out

    msgs = [{"role": "system", "content": SYSTEM_PROMPT}]
    for values, verdict in FEW_SHOT:
        msgs.append({"role": "user", "content": user_text(values)})
        msgs.append({"role": "assistant", "content": VERDICT_WORDS[verdict]})
    msgs.append({"role": "user", "content": user_text(SAMPLE_VALUES)})
    return msgs


SAMPLE_VALUES = (1, 12, 345, 6789, 42, 1)


# --- Tokenizer helpers ---------------------------------------------------------------------------


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Tok:
    """Thin wrapper over the pinned tokenizer."""

    def __init__(self, tokenizer_dir: Path) -> None:
        from tokenizers import Tokenizer

        self.dir = tokenizer_dir
        path = tokenizer_dir / "tokenizer.json"
        digest = _sha256(path)
        if digest != TOKENIZER_SHA256:
            raise SystemExit(f"tokenizer.json sha256 {digest} != pinned {TOKENIZER_SHA256}")
        self.tk = Tokenizer.from_file(str(path))

    def enc(self, text: str) -> list[int]:
        return list(self.tk.encode(text, add_special_tokens=False).ids)

    def dec(self, ids: list[int]) -> str:
        return str(self.tk.decode(ids, skip_special_tokens=False))

    def tid(self, s: str) -> int:
        v = self.tk.token_to_id(s)
        if v is None:
            raise SystemExit(f"no token {s!r}")
        return int(v)


def tokenizer_dir_from_env() -> Path:
    """Where the tokenizer files are."""
    return Path(os.environ.get("SEKISHO_TOKENIZER_DIR", str(DEFAULT_TOKENIZER_DIR)))


def tokenizer_available(tokenizer_dir: Path | None = None) -> bool:
    """True if the pinned tokenizer.json is present."""
    d = tokenizer_dir or tokenizer_dir_from_env()
    return (d / "tokenizer.json").is_file()


def render_chat_template(tokenizer_dir: Path, messages: list[dict[str, str]]) -> str:
    """Render messages with the model's own chat template, as Hugging Face transformers does."""
    from jinja2.sandbox import ImmutableSandboxedEnvironment

    def raise_exception(msg: str) -> None:
        raise RuntimeError(msg)

    env = ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
    env.globals["raise_exception"] = raise_exception
    tmpl = env.from_string((tokenizer_dir / "chat_template.jinja").read_text())
    return str(tmpl.render(messages=messages, bos_token=BOS, add_generation_prompt=True))


# --- Build ---------------------------------------------------------------------------------------


def build(tokenizer_dir: Path) -> dict[str, Any]:
    """Build the template dict that goes into template.json. Raises on any failed check."""
    import tokenizers

    tok = Tok(tokenizer_dir)
    checks: dict[str, Any] = {}

    # Digits and hex: single vocabulary tokens whose decoded text is the character.
    digit_ids = [tok.tid(str(d)) for d in range(10)]
    hex_ids = digit_ids + [tok.tid(c) for c in "abcdef"]
    for c, i in zip("0123456789abcdef", hex_ids, strict=True):
        assert tok.enc(c) == [i], c
        assert tok.dec([i]) == c, c
    checks["digits"] = {str(d): digit_ids[d] for d in range(10)}
    checks["hex"] = {c: i for c, i in zip("0123456789abcdef", hex_ids, strict=True)}
    # The contract writes digit and hex ids with one byte each and computes them from two bases.
    assert all(i < 256 for i in hex_ids)
    assert digit_ids == list(range(digit_ids[0], digit_ids[0] + 10))
    assert hex_ids[10:] == list(range(hex_ids[10], hex_ids[10] + 6))
    checks["three_digit_grouping"] = {"12345": tok.enc("12345"), "0001": tok.enc("0001")}

    # Verdict words: one token as the assistant's first reply token, followed by the end token.
    header = "<|header_start|>assistant<|header_end|>\n\n"
    header_ids = tok.enc(header)
    end_id = tok.tid(END_TOKEN)
    verdict_ids: dict[str, int] = {}
    verdict_checks: dict[str, Any] = {}
    for word in sorted({"CLEAN", "SUSPICIOUS", *VERDICT_WORDS.values()}):
        ids = tok.enc(header + word + END_TOKEN)
        assert ids[: len(header_ids)] == header_ids
        reply = ids[len(header_ids) :]
        verdict_checks[word] = {"reply_ids": reply, "single_token": len(reply) == 2 and reply[1] == end_id}
    for verdict, word in VERDICT_WORDS.items():
        if not verdict_checks[word]["single_token"]:
            raise SystemExit(f"verdict word {word!r} is not one token after the assistant header")
        verdict_ids[verdict] = verdict_checks[word]["reply_ids"][0]
    checks["verdict_words"] = verdict_checks
    checks["end_token"] = {"text": END_TOKEN, "id": end_id}

    # Filler.
    checks["filler"] = {
        "id": FILLER_ID,
        "vocab_entry": tok.tk.id_to_token(FILLER_ID),
        "decoded": tok.dec([FILLER_ID]),
    }

    # Token names: equal token counts, with the leading space they have after "token:".
    names = [tok.enc(" " + n) for n in TOKEN_NAMES]
    name_len = len(names[0])
    assert all(len(n) == name_len for n in names), names
    for n, ids in zip(TOKEN_NAMES, names, strict=True):
        assert tok.dec(ids) == " " + n

    # Prompt.
    segs = _prompt_segments()
    prompt: list[int] = []
    fields: dict[str, tuple[int, int]] = {}
    text_template = ""
    sample_text = ""
    canonical_digit_ids: list[int] = []  # the prompt with each digit run tokenized as plain text
    sample = dict(zip(DECIMAL_FIELDS, SAMPLE_VALUES, strict=True))
    for s in segs:
        if s.kind == "text":
            ids = tok.enc(s.text)
            prompt += ids
            canonical_digit_ids += ids
            text_template += s.text
            sample_text += s.text
        elif s.kind == "digits":
            digits = f"{s.value:0{s.width}d}"
            prompt += [digit_ids[int(c)] for c in digits]
            canonical_digit_ids += tok.enc(digits)
            text_template += digits
            sample_text += digits
        elif s.kind == "name":
            prompt += names[s.value]
            canonical_digit_ids += names[s.value]
            text_template += " " + TOKEN_NAMES[s.value]
            sample_text += " " + TOKEN_NAMES[s.value]
        elif s.kind == "slot_name":
            fields["tokenName"] = (len(prompt), name_len)
            prompt += [0] * name_len
            canonical_digit_ids += names[SAMPLE_VALUES[0]]
            text_template += " {tokenName}"
            sample_text += " " + TOKEN_NAMES[SAMPLE_VALUES[0]]
        elif s.kind == "slot_digits":
            fields[s.field] = (len(prompt), s.width)
            prompt += [0] * s.width
            digits = f"{sample[s.field]:0{s.width}d}"
            canonical_digit_ids += tok.enc(digits)
            text_template += "{" + s.field + "}"
            sample_text += digits
        else:  # pragma: no cover
            raise AssertionError(s.kind)

    P = len(prompt)
    r, e = P - 1, P + 1
    assert P + 2 + DOMAIN_LEN <= T, P
    fields["chainId"] = (P + 2, 20)
    fields["gate"] = (P + 22, 40)
    fields["withdrawalId"] = (P + 62, 20)
    assert set(fields) == set(FIELD_ORDER)

    # Conformance: the prompt text equals the model's own chat template output, and each literal
    # run tokenizes in place exactly as it does in the whole text (only digit runs differ).
    rendered = render_chat_template(tokenizer_dir, _chat_messages())
    if rendered != sample_text:
        raise SystemExit("prompt text differs from the chat template rendering")
    canonical = tok.enc(rendered)
    if canonical != canonical_digit_ids:
        raise SystemExit("a template run tokenizes differently in context")
    checks["chat_template_render_matches"] = True
    checks["literal_runs_tokenize_in_context"] = True

    # Reply in context: the verdict token and the end token follow the prompt, as the tokenizer
    # would encode the full conversation text.
    for verdict, word in VERDICT_WORDS.items():
        full = tok.enc(rendered + word + END_TOKEN)
        assert full[: len(canonical)] == canonical, verdict
        assert full[len(canonical) :] == [verdict_ids[verdict], end_id], verdict

    prefix_end = min(pos for pos, _ in fields.values())
    suffix_start = fields["newRecipient"][0] + 1
    tmpl = Template(
        T=T,
        P=P,
        r=r,
        e=e,
        prompt_ids=tuple(prompt),
        clean_id=verdict_ids["CLEAN"],
        suspicious_id=verdict_ids["SUSPICIOUS"],
        end_id=end_id,
        filler_id=FILLER_ID,
        digit_ids=tuple(digit_ids),
        hex_ids=tuple(hex_ids),
        token_names=tuple(tuple(n) for n in names),
        fields=fields,
    )

    meta_files = {}
    for fname in (
        "tokenizer_config.json",
        "chat_template.jinja",
        "special_tokens_map.json",
        "generation_config.json",
    ):
        p = tokenizer_dir / fname
        if p.is_file():
            meta_files[fname] = _sha256(p)

    return {
        "status": STATUS,
        "version": "sekisho.template.v1",
        "layout": "A",
        "tokenizer": {
            "repo": TOKENIZER_REPO,
            "revision": TOKENIZER_REVISION,
            "file": "tokenizer.json",
            "sha256": TOKENIZER_SHA256,
            "size": TOKENIZER_SIZE,
            "flashprove_pin": "9e2bdd8ff5bf9c62f18263d7dac189b0400b260c scales/README.md",
            "flashprove_meta_revision": FLASHPROVE_META_REVISION,
            "other_files_sha256": meta_files,
            "tokenizers_version": tokenizers.__version__,
        },
        "T": T,
        "P": P,
        "r": r,
        "e": e,
        "verdict_words": VERDICT_WORDS,
        "verdict_ids": verdict_ids,
        "end_id": end_id,
        "filler_id": FILLER_ID,
        "digit_ids": digit_ids,
        "hex_ids": hex_ids,
        "token_names": [
            {"index": i, "name": n, "ids": ids}
            for i, (n, ids) in enumerate(zip(TOKEN_NAMES, names, strict=True))
        ],
        "fields": [{"name": f, "position": fields[f][0], "width": fields[f][1]} for f in FIELD_ORDER],
        "template_hash": "0x" + keccak256(tmpl.canonical_bytes()).hex(),
        "prompt_ids": prompt,
        "prefix_ids": prompt[:prefix_end],
        "suffix_ids": prompt[suffix_start:],
        "text_template": text_template,
        "reply_and_filler_template": (
            "{verdict}"
            + END_TOKEN
            + "{chainId}{gate}{withdrawalId}"
            + f"{{filler x {T - P - 2 - DOMAIN_LEN}}}"
        ),
        "checks": checks,
    }


def vocab_subset(tokenizer_dir: Path, template: dict[str, Any]) -> dict[str, Any]:
    """id -> decoded string for every id PromptCodec can emit."""
    tok = Tok(tokenizer_dir)
    ids: set[int] = set(template["prompt_ids"])
    ids |= set(template["digit_ids"]) | set(template["hex_ids"])
    ids |= set(template["verdict_ids"].values())
    ids |= {template["end_id"], template["filler_id"]}
    for n in template["token_names"]:
        ids |= set(n["ids"])
    return {
        "tokenizer": {"repo": TOKENIZER_REPO, "revision": TOKENIZER_REVISION, "sha256": TOKENIZER_SHA256},
        "template_hash": template["template_hash"],
        "note": "Decoded strings, one per token id, concatenated to render a request. Token 0 is a lone "
        "byte 0xC0 and decodes to U+FFFD.",
        "tokens": {str(i): tok.dec([i]) for i in sorted(ids)},
    }


# --- Writers -------------------------------------------------------------------------------------


def dump_json(obj: object) -> str:
    """Stable JSON: two-space indent, lists of numbers on one line."""

    def enc(o: object, ind: int) -> str:
        pad = "  " * ind
        if isinstance(o, dict):
            if not o:
                return "{}"
            items = [f"{pad}  {json.dumps(k)}: {enc(v, ind + 1)}" for k, v in o.items()]
            return "{\n" + ",\n".join(items) + "\n" + pad + "}"
        if isinstance(o, list):
            if all(isinstance(x, int | str | bool) or x is None for x in o) and not any(
                isinstance(x, str) for x in o
            ):
                return "[" + ", ".join(json.dumps(x) for x in o) + "]"
            if not o:
                return "[]"
            items = [f"{pad}  {enc(v, ind + 1)}" for v in o]
            return "[\n" + ",\n".join(items) + "\n" + pad + "]"
        return json.dumps(o, ensure_ascii=False)

    return enc(obj, 0) + "\n"


def _le_hex(words: list[int]) -> str:
    return b"".join(w.to_bytes(4, "little") for w in words).hex()


def _hex_constant(name: str, hexstr: str, per_line: int = 96) -> str:
    """A bytes constant split into adjacent hex literals, laid out as forge fmt wants."""
    chunks = [hexstr[i : i + per_line] for i in range(0, len(hexstr), per_line)]
    first = f'    bytes internal constant {name} = hex"{chunks[0]}"'
    rest = [f'        hex"{c}"' for c in chunks[1:]]
    return "\n".join([first, *rest]) + ";"


def solidity(template: dict[str, Any]) -> str:
    """PromptTemplate.sol: the template as constants."""
    t = Template.from_json(template)
    pos = {f["name"]: f["position"] for f in template["fields"]}
    names_words = [w for n in t.token_names for w in n]
    lines = [
        "// SPDX-License-Identifier: Apache-2.0",
        "pragma solidity ^0.8.28;",
        "",
        "// GENERATED by pipeline/sekisho/template_gen.py from the pinned Llama 4 Maverick tokenizer.",
        "// Do not edit.",
        f"// {STATUS}.",
        f"// Tokenizer: {TOKENIZER_REPO}@{TOKENIZER_REVISION}, tokenizer.json sha256 {TOKENIZER_SHA256}.",
        f"// Template hash: {template['template_hash']}.",
        "",
        "/// @title PromptTemplate",
        "/// @notice Token ids and positions of the Sekisho prompt template, layout A. SPEC § 2.3.",
        "library PromptTemplate {",
        "    /// @notice Tokens per request.",
        f"    uint256 internal constant T = {t.T};",
        "    /// @notice Position of the verdict token; the prompt is positions 0 to P - 1.",
        f"    uint256 internal constant P = {t.P};",
        "    /// @notice Range start, P - 1.",
        f"    uint32 internal constant R = {t.r};",
        "    /// @notice Range end, P + 1.",
        f"    uint32 internal constant E = {t.e};",
        f"    /// @notice Verdict token for Verdict.Clean: {template['verdict_words']['CLEAN']!r}.",
        f"    uint32 internal constant CLEAN_ID = {t.clean_id};",
        f"    /// @notice Verdict token for Verdict.Suspicious: {template['verdict_words']['SUSPICIOUS']!r}.",
        f"    uint32 internal constant SUSPICIOUS_ID = {t.suspicious_id};",
        "    /// @notice End token of an assistant turn, <|eot|>.",
        f"    uint32 internal constant END_ID = {t.end_id};",
        "    /// @notice Padding token after the domain separator.",
        f"    uint32 internal constant FILLER_ID = {t.filler_id};",
        "    /// @notice Token id of the digit 0; digits 0 to 9 are DIGIT_BASE + d.",
        f"    uint8 internal constant DIGIT_BASE = {t.digit_ids[0]};",
        "    /// @notice Token id of the hex character a; a to f are HEX_ALPHA_BASE + (h - 10).",
        f"    uint8 internal constant HEX_ALPHA_BASE = {t.hex_ids[10]};",
        "    /// @notice Number of token names (valid tokenIndex values).",
        f"    uint256 internal constant NAME_COUNT = {len(t.token_names)};",
        "    /// @notice Tokens per token name.",
        f"    uint256 internal constant NAME_LEN = {t.name_len};",
        "    /// @notice Field positions in the request.",
        f"    uint256 internal constant POS_TOKEN_NAME = {pos['tokenName']};",
        f"    uint256 internal constant POS_TOKEN_INDEX = {pos['tokenIndex']};",
        f"    uint256 internal constant POS_AMOUNT_BPS = {pos['amountBps']};",
        f"    uint256 internal constant POS_OUTFLOW_1H_BPS = {pos['outflow1hBps']};",
        f"    uint256 internal constant POS_OUTFLOW_24H_BPS = {pos['outflow24hBps']};",
        f"    uint256 internal constant POS_COUNT_1H = {pos['count1h']};",
        f"    uint256 internal constant POS_NEW_RECIPIENT = {pos['newRecipient']};",
        f"    uint256 internal constant POS_CHAIN_ID = {pos['chainId']};",
        f"    uint256 internal constant POS_GATE = {pos['gate']};",
        f"    uint256 internal constant POS_WITHDRAWAL_ID = {pos['withdrawalId']};",
        "",
        "    /// @notice Token names by tokenIndex, NAME_LEN uint32 little-endian words each.",
        _hex_constant("NAMES_LE", _le_hex(names_words)),
        "",
        "    /// @notice The P prompt tokens as uint32 little-endian words, zero in every field slot.",
        _hex_constant("PROMPT_LE", _le_hex(list(t.prompt_ids))),
        "}",
        "",
    ]
    return "\n".join(lines)


def outputs(tokenizer_dir: Path) -> dict[Path, str]:
    """Every generated file and its content."""
    template = build(tokenizer_dir)
    return {
        TEMPLATE_JSON: dump_json(template),
        VOCAB_JSON: dump_json(vocab_subset(tokenizer_dir, template)),
        SOLIDITY_OUT: solidity(template),
    }


def main(argv: list[str] | None = None) -> int:
    """Entry point."""
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0] if __doc__ else None)
    ap.add_argument("--tokenizer-dir", type=Path, default=tokenizer_dir_from_env())
    ap.add_argument("--check", action="store_true", help="exit 1 if a generated file is stale")
    args = ap.parse_args(argv)
    stale = []
    for path, content in outputs(args.tokenizer_dir).items():
        if args.check:
            if not path.is_file() or path.read_text() != content:
                stale.append(path)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
            print(f"wrote {path.relative_to(REPO_ROOT)}")
    for p in stale:
        print(f"stale: {p.relative_to(REPO_ROOT)}", file=sys.stderr)
    return 1 if stale else 0


if __name__ == "__main__":
    raise SystemExit(main())
