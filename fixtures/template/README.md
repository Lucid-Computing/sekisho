# fixtures/template

The Sekisho prompt template for Llama 4 Maverick, as token ids. Spec: [SPEC § 2.3](../../docs/SPEC.md#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain).

## Status: frozen

This template was frozen on 2026-12-04, after M1 check 5 passed ([MILESTONES M1](../../docs/MILESTONES.md#m1-checks), results in [M1-results.md](../../docs/spikes/M1-results.md)). Maverick's integer model scored the six demo rows (D1, D2, D2-w1 to D2-w4) with this template and without proofs. It answered CLEAN on D1 and FLAG on the five D2 withdrawals, 6 of 6 correct, then `<|eot|>` each time. The run used one NVIDIA H200 on Hugging Face Jobs, FlashProve `9e2bdd8`, Sekisho commit `346898e` plus uncommitted work. The proofs of M3 were made over these exact request bytes. Do not change the template: any change moves `templateHash`, every request hash and every hash in `fixtures/scenarios/`, and voids those proofs.

The verdict words are CLEAN for `Verdict.Clean` and FLAG for `Verdict.Suspicious`. The gate and the UI keep the label "Suspicious". Anything that parses or scores the model's reply must take the words from `template.json` (`verdict_words`), never the literal SUSPICIOUS.

## Files

| File | What it holds |
|---|---|
| `template.json` | Prompt token ids, field positions, P, r, e, T, digit and hex tables, verdict ids, end id, filler id, token names, tokenizer pin, template hash, decoded text with placeholders, and the recorded tokenizer checks |
| `vocab_subset.json` | id to decoded string for every id `PromptCodec` can emit (166 ids). The web Inspector renders requests with it |

Both files, and `contracts/src/gate/PromptTemplate.sol`, are generated. Do not edit them by hand:

```sh
cd pipeline
uv run python -m sekisho.template_gen           # write
uv run python -m sekisho.template_gen --check   # exit 1 if stale; also a pytest
```

The generator reads the tokenizer from `$SEKISHO_TOKENIZER_DIR`, default `../sekisho-deps/tokenizer` next to the repository.

## Tokenizer pin

| Item | Value |
|---|---|
| Repository | `unsloth/Llama-4-Maverick-17B-128E-Instruct` (ungated copy of Meta's) |
| Revision | `86c5ecb6f2fbddf604c60120125fb202e09f2556` |
| `tokenizer.json` | 27,948,578 bytes, sha256 `172c9eb4beafc72601690da3ccfcede5c2e6806a8d5ec1fca33e22acea8023a4` |
| FlashProve's digest | The same sha256, for `meta-llama/Llama-4-Maverick-17B-128E-Instruct` at `73d14711bcc77c16df3470856949c3764056b617` (FlashProve `9e2bdd8`, `scales/README.md`) |
| Chat template | `chat_template.jinja` at the same revision, sha256 in `template.json`. FlashProve publishes no digest for it, so it is checked only against the copy at this revision |
| Library | `tokenizers` 0.23.3 (FlashProve used 0.22.2) |

The generator refuses a `tokenizer.json` with any other sha256. Downloaded and checked on 2026-12-04 on an Apple M3 Max, macOS 15 (Darwin 24.6).

To get the files, run from the repository root:

```sh
hf download unsloth/Llama-4-Maverick-17B-128E-Instruct \
  --revision 86c5ecb6f2fbddf604c60120125fb202e09f2556 \
  tokenizer.json chat_template.jinja tokenizer_config.json special_tokens_map.json generation_config.json \
  --local-dir ../sekisho-deps/tokenizer
```

The generator loads `tokenizer.json` and renders `chat_template.jinja`. It also records the sha256 of `tokenizer_config.json`, `chat_template.jinja`, `special_tokens_map.json` and `generation_config.json` in `template.json` (`other_files_sha256`), so `--check` reports the files stale if one is missing. The tokenizer tests in `pipeline/tests/test_template.py` fail without these files. Set `SEKISHO_SKIP_TOKENIZER=1` to skip them instead ([pipeline/README.md](../../pipeline/README.md)).

## M1 check 4 results

Recorded 2026-12-04, Apple M3 Max, macOS 15 (Darwin 24.6), repo commit `346898e` plus uncommitted work, with the pinned tokenizer above. The ids are in `template.json` under `checks`.

| Check | Result | Ids |
|---|---|---|
| CLEAN is one token as the first reply token after `<\|header_start\|>assistant<\|header_end\|>\n\n` | Yes | 199905 |
| SUSPICIOUS is one token there | **No.** It is 4 tokens in every context tried: `S`, `US`, `PIC`, `IOUS` | 63, 2564, 116728, 79884 |
| FLAG, the word for `Verdict.Suspicious`, is one token there | Yes | 72986 |
| Digits 0 to 9 are single tokens | Yes | 28 to 37 |
| Hex a to f are single tokens (no leading space) | Yes | 77 to 82 |
| End of an assistant turn | `<\|eot\|>`; the chat template closes every turn with it | 200008 |
| Filler token | Token 0 (vocabulary entry `À`, the lone byte 0xC0; decodes to U+FFFD) | 0 |
| Token names have equal length | Yes: ` WETH` and ` USDC` are 2 tokens each after `token:` | 484, 14936 / 2792, 12781 |

Llama 4 groups up to three digits into one token (`12345` encodes as 7235, 2127). The codec writes one digit token per digit, a tokenization the model would not produce from text. This is expected ([SPEC § 2.3](../../docs/SPEC.md#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain), condition C) and check 5 showed that the model tolerates it on the six demo rows.

**FLAG stands for SUSPICIOUS.** The layout needs two single-token verdict words, and SUSPICIOUS is 4 tokens. The template writes FLAG for `Verdict.Suspicious` in the instruction, in the few-shot answers and at position P. The words are set in `pipeline/sekisho/template_gen.py` (`VERDICT_WORDS`).

**Why token 0 as filler.** FlashProve's own tools pad with token 0, and FlashProve warns that with some filler tokens a request may have no proof (`verifier/docs/output.md`). Its range checks on real weights were counted on windows padded with token 0 (`lean/GAPS.md`). The pad token `<|finetune_right_pad|>` (200018) reads better but is untested there. Filler sits after the verdict, so with causal attention it does not change what the model reads before the verdict.

## Layout A

| Item | Value |
|---|---|
| T | 1024 |
| Prompt | positions 0 to 678 (P = 679 tokens): system turn, four few-shot turns (CLEAN, FLAG, CLEAN, FLAG), the withdrawal turn, the assistant header |
| Verdict | position P = 679 |
| End token | position P + 1 = 680 |
| Range | r = 678, e = 680 |
| Domain separator | chainId 681 to 700 (20 digits), gate 701 to 740 (40 lowercase hex), withdrawalId 741 to 760 (20 digits) |
| Padding | token 0 from 761 to 1023 (263 tokens) |

Feature fields, one digit token per digit, zero-padded:

| Field | Position | Width |
|---|---|---|
| tokenName | 608 | 2 tokens (` WETH` for index 0, ` USDC` for index 1) |
| tokenIndex | 613 | 2 |
| amountBps | 621 | 5 |
| outflow1hBps | 636 | 5 |
| outflow24hBps | 651 | 5 |
| count1h | 663 | 4 |
| newRecipient | 673 | 1 |

The withdrawal turn reads:

```
Withdrawal to check:
token: {tokenName} (index {tokenIndex})
amount_bps: {amountBps}
outflow_1h_bps: {outflow1hBps}
outflow_24h_bps: {outflow24hBps}
count_1h: {count1h}
new_recipient: {newRecipient}
```

The full decoded text is `text_template` in `template.json`.

The codec refuses `tokenIndex` values without a name (2 and above), as well as values over a field's width.

## Checks the generator runs

1. `tokenizer.json` has the pinned sha256.
2. The prompt text equals the model's own chat template rendering (Jinja, as in `transformers`) of the same messages with `add_generation_prompt`.
3. Every literal run of template tokens tokenizes in place exactly as in the whole text. Only the digit runs differ from the tokenizer's own encoding.
4. Encoding the full conversation text with the reply gives the verdict id and then 200008 right after the prompt.
5. Each verdict word, digit, hex character and token name passes the single-token checks in the table above.

## templateHash

`templateHash = keccak256(canonical)`, where `canonical` is the ASCII tag `sekisho.template.v1` followed by uint32 little-endian words, in this order:

1. T, P, r, e
2. clean id, suspicious id, end id, filler id
3. the 10 digit ids (0 to 9), then the 16 hex ids (0 to 9, a to f)
4. name count, name length, then each name's ids by index
5. field count (10), then (position, width) for tokenName, tokenIndex, amountBps, outflow1hBps, outflow24hBps, count1h, newRecipient, chainId, gate, withdrawalId
6. the P prompt ids, with 0 in every field slot

`PromptCodec` computes it in its constructor from its constants (`canonicalTemplate()` returns the bytes). `sekisho.codec.Template.canonical_bytes` computes the same bytes. The frozen value is `0xd258a22fcba381d0d0f1df11368739e0e31e73447e95e5232f9839d236464d99`.
