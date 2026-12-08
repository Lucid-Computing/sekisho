"""Template fixtures: vocab_subset decoding, tokenizer conformance, generated files up to date."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from sekisho import codec, scenarios_gen, template_gen
from sekisho.codec import TEMPLATE_PATH, VOCAB_PATH, Features, Verdict

TEMPLATE = json.loads(TEMPLATE_PATH.read_text())
F = Features(0, 15, 15, 15, 1, True)
GATE = "0x5e1540ce5e1540ce5e1540ce5e1540ce5e1540ce"


def require_tokenizer() -> Path:
    """The pinned tokenizer directory. Fails if it is missing, unless SEKISHO_SKIP_TOKENIZER=1 (then skips).

    Same rule as the differential test: the conformance check against the real tokenizer and chat template
    must not pass silently by not running.
    """
    d = template_gen.tokenizer_dir_from_env()
    if template_gen.tokenizer_available(d):
        return d
    if os.environ.get("SEKISHO_SKIP_TOKENIZER") == "1":
        pytest.skip(f"tokenizer.json not found in {d} and SEKISHO_SKIP_TOKENIZER=1")
    pytest.fail(
        f"tokenizer.json not found in {d}: the tokenizer conformance tests need it. Download the pinned "
        "tokenizer (fixtures/template/README.md) or set SEKISHO_TOKENIZER_DIR; SEKISHO_SKIP_TOKENIZER=1 skips"
    )


@pytest.fixture
def tokenizer_dir() -> Path:
    """The pinned tokenizer directory, under the rule of require_tokenizer."""
    return require_tokenizer()


def _expected_text(chain_id: int, gate: str, wid: int, f: Features, verdict: Verdict) -> str:
    t = codec.load_template()
    v = f.values()
    text = TEMPLATE["text_template"].replace("{tokenName}", TEMPLATE["token_names"][f.token_index]["name"])
    for name, width in codec.FEATURE_WIDTHS.items():
        text = text.replace("{" + name + "}", f"{v[name]:0{width}d}")
    word = TEMPLATE["verdict_words"]["CLEAN" if verdict == Verdict.CLEAN else "SUSPICIOUS"]
    text += word + "<|eot|>"
    text += f"{chain_id:020d}" + gate.lower().removeprefix("0x") + f"{wid:020d}"
    filler = codec.load_vocab()[t.filler_id]
    return text + filler * (t.T - t.P - 2 - 80)


def test_vocab_subset_covers_every_emittable_id() -> None:
    t = codec.load_template()
    vocab = codec.load_vocab()
    ids = set(t.prompt_ids) | set(t.digit_ids) | set(t.hex_ids)
    ids |= {t.clean_id, t.suspicious_id, t.end_id, t.filler_id}
    ids |= {i for n in t.token_names for i in n}
    assert ids <= set(vocab)
    assert set(vocab) == ids


@pytest.mark.parametrize("verdict", [Verdict.CLEAN, Verdict.SUSPICIOUS])
def test_decoded_request_matches_template_text(verdict: Verdict) -> None:
    tokens, _, _ = codec.request_tokens(31337, GATE, 1, F, verdict)
    assert codec.decode(tokens) == _expected_text(31337, GATE, 1, F, verdict)


def test_decoded_prompt_shape() -> None:
    tokens, _, _ = codec.request_tokens(31337, GATE, 1, F, Verdict.CLEAN)
    text = codec.decode(tokens)
    assert text.startswith("<|begin_of_text|><|header_start|>system<|header_end|>\n\n")
    assert "Withdrawal to check:\ntoken: WETH (index 00)\namount_bps: 00015\n" in text
    assert "<|header_start|>assistant<|header_end|>\n\nCLEAN<|eot|>00000000000000031337" in text


def test_decode_unknown_token() -> None:
    with pytest.raises(codec.UnknownToken):
        codec.decode([123456789])


def test_template_records_tokenizer_pin() -> None:
    tk = TEMPLATE["tokenizer"]
    assert tk["sha256"] == template_gen.TOKENIZER_SHA256
    assert tk["revision"] == template_gen.TOKENIZER_REVISION
    assert TEMPLATE["status"] == template_gen.STATUS
    assert TEMPLATE["status"].startswith("FROZEN")
    assert TEMPLATE["checks"]["verdict_words"]["SUSPICIOUS"]["single_token"] is False
    assert TEMPLATE["checks"]["verdict_words"]["CLEAN"]["single_token"] is True


@pytest.mark.parametrize("verdict", [Verdict.CLEAN, Verdict.SUSPICIOUS])
def test_vocab_decode_matches_real_tokenizer(verdict: Verdict, tokenizer_dir: Path) -> None:
    tok = template_gen.Tok(tokenizer_dir)
    tokens, _, _ = codec.request_tokens(31337, GATE, 12345, Features(1, 99_999, 0, 7, 9_999, False), verdict)
    assert tok.dec(tokens) == codec.decode(tokens)
    for tid, s in codec.load_vocab().items():
        assert tok.dec([tid]) == s


def test_template_generator_output_up_to_date(tokenizer_dir: Path) -> None:
    for path, content in template_gen.outputs(tokenizer_dir).items():
        assert Path(path).read_text() == content, f"{path} is stale: run python -m sekisho.template_gen"


def test_scenario_fixtures_up_to_date() -> None:
    for path, content in scenarios_gen.outputs().items():
        assert Path(path).read_text() == content, f"{path} is stale: run python -m sekisho.scenarios_gen"


def test_vocab_file_records_template_hash() -> None:
    assert json.loads(VOCAB_PATH.read_text())["template_hash"] == TEMPLATE["template_hash"]


def test_missing_tokenizer_fails_unless_skip_is_set(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SEKISHO_TOKENIZER_DIR", str(tmp_path))
    monkeypatch.delenv("SEKISHO_SKIP_TOKENIZER", raising=False)
    with pytest.raises(pytest.fail.Exception, match=r"tokenizer\.json not found"):
        require_tokenizer()
    monkeypatch.setenv("SEKISHO_SKIP_TOKENIZER", "1")
    with pytest.raises(pytest.skip.Exception):
        require_tokenizer()
