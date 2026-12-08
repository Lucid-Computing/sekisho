# fixtures/score-set

The request set for the GPU session. The integer model scores the staged rows for M1 check 5: by default only the six `prove=yes` rows, all 106 with `SEKISHO_STAGE_ALL=1` (see the pass criterion below). `cp_prove` proves the rows marked `prove=yes` for M3 task 6: D1, and all five D2 withdrawals, which a D2 replay with real proofs needs. The directory interface is in [scripts/gpu/README.md](../../scripts/gpu/README.md#the-request-directory-interface-with-the-pipeline).

## Build it

```sh
make score-set
```

This runs `uv run python -m sekisho.score_set build` in `pipeline/`, then `python3 scripts/gpu/reqtool.py check fixtures/score-set/requests`. It writes the request directory to `requests/` here and rewrites the three lists below. Git ignores `requests/` (`.gitignore` here): the 106 request files (4,104 bytes each) are built on demand and checked against `sha256sums.txt`.

| File | In git | What it holds |
|---|---|---|
| `expected.tsv` | yes | `name`, `expected`, `prove`, one row per request |
| `set.tsv` | yes | Every row's class, kind, chain id, gate, withdrawal id, features, request hash and a one-line story |
| `sha256sums.txt` | yes | sha256 of each `.req` file. `reqtool.py check` verifies it |
| `requests/` | no | The directory to copy to the GPU host: the `.req` files, the three lists and `tokens.json` |

A pytest fails if the three lists differ from a fresh build. Rebuild after any change to the template, the scenarios or the generator. Every hash changes with the template. After a template change, run `uv run python -m sekisho.scenarios_gen` first: the build checks D1 and D2 against the fixture hashes.

## What is in it

106 rows, in this order:

| Rows | Class | Expected | prove | Source |
|---|---|---|---|---|
| `D1` | clean | CLEAN | yes | `fixtures/scenarios/D1.json`, withdrawal 1 |
| `D2` | drain | SUSPICIOUS | yes | `fixtures/scenarios/D2.json`, withdrawal 5 |
| `D2-w1` to `D2-w4` | drain | SUSPICIOUS | yes | D2's earlier withdrawals 1 to 4 |
| `S-clean-<kind>-NN`, 4 kinds x 11 | clean | CLEAN | no | synthetic: `quiet`, `busy`, `returning`, `after-deposit` |
| `S-drain-<kind>-NN`, 4 kinds x 10 | drain | SUSPICIOUS | no | synthetic: `single`, `burst`, `split`, `slow` |
| `S-ambiguous-<kind>-NN`, 4 kinds x 4 | ambiguous | its lean | no | synthetic: `large-known`, `mid-new`, `hour`, `day` |

Totals: 45 clean, 45 drain, 16 ambiguous. `SUSPICIOUS` is the gate's `Verdict.Suspicious`. The prompt's word for it is FLAG (token 72986), as `tokens.json` records under `verdict_words` and `verdict_ids`. The tools read the ids, not the word.

**D1 and D2** come from the fixture files as they are: features, chain id 31337, the devnet gate `0x0165878a594ca255338adfa4d48449f69242eb8f` and the withdrawal ids. The build stops if a request hash differs from the fixture's hash for the expected verdict.

**Synthetic rows** use the same chain id and gate, with withdrawal ids 1001 to 1100. Each is a small scenario: bridge balances, a history of earlier withdrawals and deposits, then the scored withdrawal. Its features come from replaying that history through `pipeline/sekisho/features_ref.py`, the reference of the gate's rules (SPEC § 2.2). No row is a hand-picked feature tuple. During the replay, ordinary withdrawals are paid out when the fast-path cap allows, and forged ones are held. The draws are seeded (seed 20261204), so the build is the same on every machine. No two rows share features.

**Classes** come from the final features, not from the story:

| Class | Rule |
|---|---|
| drain | `amountBps >= 1500`, or `outflow1hBps >= 2500`, or `outflow24hBps >= 5000` |
| clean | `amountBps <= 100`, `outflow1hBps <= 200`, `outflow24hBps <= 500` and `count1h <= 20` |
| ambiguous | everything else |

The template's own examples sit inside these classes: its clean examples ask 8 and 35 basis points, its drain examples 1,800 and 2,400. A draw that lands in another class than its kind is drawn again. An ambiguous row's request holds a lean: SUSPICIOUS if `amountBps >= 500`, `outflow1hBps >= 1000` or `outflow24hBps >= 2500`, else CLEAN. The lean is only a label. Ambiguous rows do not count in the pass criterion.

**The verdict a request holds** is its expected verdict. The scorer ignores it: it reads the model's own choice at P and P+1. It matters for the rows to prove, which `cp_prove` proves as they are.

## Pass criterion for M1 check 5

This criterion decides when the template freezes and when M3 may prove ([MILESTONES](../../docs/MILESTONES.md#m1-checks), M1 task 5; [SPEC § 2.3](../../docs/SPEC.md#23-ipromptcodec-and-promptcodec-the-request-is-built-on-chain), condition C). "The model's choice" is the integer model's greedy top token, as `scripts/gpu/score_requests.py` reads it.

**Owner decision, 2026-12-04.** By default `scripts/gpu/hf/stage.sh` stages only the six `prove=yes` demo rows (D1, D2, D2-w1 to D2-w4), and every one of them must be right. The 100 synthetic rows are dropped, because the class split is not the point of the demo. The pass mark is 0.9. So the classes in rule 3 hold 1 clean row and 5 drain rows, and rule 2 covers those six. `SEKISHO_STAGE_ALL=1` restores the 106-row set and the counts below. Check 5 passed this way on 2026-12-04, 6 of 6 ([M1-results](../../docs/spikes/M1-results.md#check-5-scoring)).

1. **D1 and the five D2 withdrawals** (every `prove=yes` row). The choice at P is the verdict the request holds (D1 CLEAN 199905, each D2 withdrawal FLAG 72986). The choice at P+1 is the end token `<|eot|>` (200008). No range condition fails on the window. `score_requests.py` checks this on its own (exit 3 if not).
2. **Every row, ambiguous included.** No range condition fails, the choice at P is CLEAN or FLAG, and the choice at P+1 is `<|eot|>`. A gate needs a provable answer for any withdrawal, not only for clear ones. The range conditions are checked on the request that holds the model's own verdict, the one that would be proved. Where the model disagrees with the verdict a request holds, the scorer feeds that other request over the whole window.
3. **Clear rows.** In each class, clean (45) and drain (45), at least 90 % of rows get the expected verdict followed by `<|eot|>`: at most 4 misses per class. A floor per class stops a model that always answers one word from passing.
4. **Ambiguous rows** are reported, not counted.

Check 5 passes when all of 1 to 3 hold. The template then freezes in the same change (fixtures/template/README.md).

`scripts/gpu/40_score.sh` applies the criterion right after scoring. A pass writes `m1-check5.pass` next to `scores.tsv`, with the sha256 of the scores and of `set.tsv`. `50_prove.sh` refuses to prove without it, or if either file changed since. To apply the criterion by hand:

```sh
python3 pipeline/sekisho/score_set.py evaluate SCORES_TSV SET_TSV   # exit 0 pass, 3 fail
```

`SET_TSV` is the `set.tsv` staged with the scores. For the six-row run that is `scores/set.tsv` in the collected tar. `fixtures/score-set/set.tsv` holds all 106 rows, so it fits only a run with `SEKISHO_STAGE_ALL=1`: on fewer scored rows, `evaluate` stops on the missing rows (exit 1). On 2026-12-04 the command passed (exit 0) on `scores/scores.tsv` and `scores/set.tsv` from the collected tar `sekisho-gpu-20261204T172414Z.tar`, 6 of 6 at pass mark 0.9.

It uses the standard library only, so it also runs on the GPU host with plain `python3`. `--min-class-accuracy` changes the 90 % floor. `--pass-file F` writes F on a pass and removes it on a fail.
