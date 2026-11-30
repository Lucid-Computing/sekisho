# Spike S2: a small dedicated classifier

Status: open. Runs alongside M2 and M3. Owner: implementing agent, decision by Abdel.

## Question

Should Sekisho's verdict come from a small model trained for this one job instead of Llama 4 Maverick under a prompt? Compare detection quality, proof cost, proof size and the on-chain route each option allows.

## Why ask

Maverick is a 400B-parameter generalist reading digit tokens it would not produce itself (SPEC § 2.3). A classifier trained on the exact encoding should detect better per unit of compute, prove faster on cheaper hardware, and may produce proofs small enough for a cheaper on-chain route.

## Candidates

| # | Model | Proof system | What exists |
|---|---|---|---|
| C0 | Llama 4 Maverick, prompted (MVP baseline) | FlashProve, pinned | Runs on one H100; proof about 18.78 MB; verify about 21 s |
| C1 | TinyLlama-1.1B, dense, prompted or fine-tuned | FlashProve with patches | [Hallmark PR #190](https://github.com/AbdelStark/hallmark/pull/190) (open): its author reports commit in 35 to 44 s, prove in 9 to 12 s on a rented H100, about USD 0.40 a run, a 17.6 MB proof. Not yet merged or reproduced here |
| C2 | A small transformer trained on Sekisho's encoding (tens of millions of parameters) | FlashProve dense path, as C1 | Needs training data (below) and the C1 patches |
| C3 | Non-transformer classifier on the feature vector (MLP or small CNN) | Dedicated Circle STARK circuits (STWO), as in [Hallmark](https://github.com/AbdelStark/hallmark) | Hallmark proves exact pass or block verdicts from a byte MLP and a contextual CNN this way; its README reports 0.807 s to verify nine such proofs |

C3 is the most interesting for the chain: a narrow Circle STARK proof might be verified natively in Solidity within the gas cap, with no zkVM or pairing. To check against the proof sizes Hallmark actually produces.

## Data

No public labelled set of bridge withdrawals exists in this format. Build one:

1. **Synthetic normal traffic** from the mock bridge: realistic amount distributions per token, daily cycles, a few large legitimate withdrawals (market makers, treasury moves).
2. **Attack templates** modelled on public bridge incidents: compromised validator or operator keys draining in a burst, a verification bug letting anyone withdraw (many withdrawals copying one pattern), slow drains under rate limits. Templates describe shape (timing, size, count, recipients), not real addresses.
3. **Hard negatives**: large legitimate withdrawals, busy hours.
4. Split by scenario, not by row, so test attacks are shapes the model has not seen.

Labels are the generator's ground truth. Report precision, recall and false-positive rate at the operating point, per attack template.

## Method

1. Freeze the encoding (SPEC § 2.3) and the dataset v0.
2. Score C0 on it with the real prompt template (no proofs needed to score).
3. Train C2 or C3 on the training split; score on the test split.
4. For the best two, make one proof each and record commit time, prove time, proof size, verify time, and the on-chain route it allows.

## Decision rule

Adopt a dedicated classifier for v1 if it beats C0 on recall at an equal or lower false-positive rate and its proof route costs no more on chain. Keep C0 as the MVP either way, so the demo does not wait on training.

## Output

`docs/spikes/S2-results.md` and the dataset generator under `pipeline/sekisho/data/`.
