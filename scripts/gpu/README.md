# scripts/gpu: the GPU session

These scripts run the GPU parts of M1 and M3 in one session. The owner has no H100 at hand, so on 2026-12-04 the session ran as a Hugging Face Job on the flavor `h200x2`, using one of its two H200s ([Run as a Hugging Face Job](#run-as-a-hugging-face-job)). The same scripts also run by hand on any machine that meets the requirements below. The session does three things ([MILESTONES](../../docs/MILESTONES.md) M3):

- **M1 check 5.** Score the template on the staged requests with the integer model that FlashProve commits to. No proofs. The template froze on 2026-12-04, after this check passed.
- **M3 task 5.** Commit to the real Maverick weights with FlashProve and record how to rebuild the commitment ([docs/COMMITMENT.md](../../docs/COMMITMENT.md)).
- **M3 task 6.** Prove the D1 and D2 requests, check them with native `cp_verify`, and show that a changed filler token is rejected.

The scripts ran to completion once on a GPU, in the second Hugging Face Job of 2026-12-04, which passed every step. The first job (`6b12d1525f905d980055da8b`) stopped at checkpoint C1 after 82 s because of two script bugs, now fixed. Its measured times are in [Measured on 2026-12-04](#measured-on-2026-12-04). On a Mac the scripts stop at their first check. Every other time and size below comes from FlashProve's documentation at the pin `9e2bdd8` unless it says "ours".

Another job, or any rented machine, needs the owner's approval of its cost first (AGENTS.md, "Spending and outward actions"). A job's cost ceiling is its timeout times $10 an hour.

## What the session produces

| Output | Used by |
|---|---|
| The commitment ID, the three configuration files (`policy.txt`, `KL.bin`, `layout.txt`), the public key directory `ivk/` (`key.bin`, `leaf/0.bin`), `wsums.txt`, `fold.txt` | `SekishoConfig` (`modelId`, `configHash`), the guest, every `cp_verify` call |
| `scores.tsv` and `summary.json`: the integer model's verdict on every staged request (by default the six demo rows). `evaluate.log`, and `m1-check5.pass` if the pass criterion holds | M1 check 5; `50_prove.sh` requires the pass file |
| A proof per request (`<name>.proof`, about 18.78 MB each), its token file, `cp_verify` logs, the negative-control logs | M3, M4 (the wrap), `fixtures/manifest.json` |
| `host.txt`, timings, every log, `SHA256SUMS`, `manifest-entries.json` | The record that AGENTS.md asks for: machine, commit, date |

## The plan in one paragraph

We use FlashProve's own route for these exact weights: `examples/maverick/run.sh`. It commits with `-public-weights` and the published 32-byte seed file `examples/maverick/public-seed.bin`. So a correct run gives the **published** commitment ID `c7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46` (`examples/maverick/expected.txt`, line 5). Anyone with the public files can rebuild it. Sekisho does not need weight hiding, because the weights are public. Then the integer model scores our requests, and `cp_prove` proves the ones marked for proof. `cp_verify` checks each proof and rejects six altered copies of each.

## Machine requirements

The host must meet every row below: one GPU that `run.sh` accepts, at least 330 GB of **available** host memory, about 245 GB of local disk for upstream plus room (we plan 500 GB), and 24 or more CPUs. `00_provision_check.sh` checks these before anything long (checkpoint C1). On a shared machine where we get an ordinary account but not root, ask its admin to install what `01_root_setup.sh` installs.

| Need | Value | Source |
|---|---|---|
| GPU | one GPU of compute capability 9.0 (sm_90a) with at least 80,000 MiB and under 2,048 MiB in use, driver 580 or later. `run.sh` checks exactly this, not the model's name | examples/maverick/run.sh lines 628-656; prover/docs/build.md "What you need" |
| GPU model | `00_provision_check.sh` passes an H100, passes an H200 with a warning, and fails any other model. Upstream measured only H100s. The fit runs in float32 on the GPU, and its rounding "can differ between GPU models, drivers and torch's CUDA libraries". On an H200 the fit may therefore differ: checkpoint C3 | examples/maverick/run.sh lines 1499-1504; README.md lines 239-245 |
| One GPU only | On a host with several GPUs, set `CUDA_VISIBLE_DEVICES` to one GPU's UUID (`nvidia-smi -L`) for every step. `scripts/gpu/hf/job.sh` pins the first idle one; the others stay idle | run.sh check_gpu() reads the first entry |
| Host memory | 330 GB **available** for `cp_commit`, 290 GB for `cp_prove`, 238 GB for the integer model | examples/maverick/figures.txt lines 22, 26; integrations/vllm/integer_model/OPERATING.md lines 34-38 |
| Disk | 245 GB for upstream (232.1 GB weights, 10 GB commit, 1 GB prove), on a local disk. We plan 500 GB for the two Python environments, the build and margin | examples/maverick/README.md lines 72-73 |
| CPU | x86-64 with the SHA extensions. Upstream's timed runs used 24 CPUs on the GPU's NUMA node | prover/docs/build.md line 6; guide/performance.md line 6 |
| OS | Linux 4.14 or later, Ubuntu 22.04 or 24.04. A sandbox must allow `madvise(MADV_WIPEONFORK)`: gVisor blocks it | prover/docs/build.md line 6 |
| Account | an ordinary account, never root or `sudo` | examples/maverick/README.md lines 63-66 |

For the rented fallback: many single-H100 offers have only 125 to 240 GB of host memory. They cannot commit. See the cost estimate for offers that meet 330 GB.

## The request directory (interface with the pipeline)

`pipeline/sekisho/score_set.py` builds the directory on any machine, from `pipeline/sekisho/codec.py`, and `reqtool.py check` checks it, with no GPU. Both must pass before the session starts. Then copy the directory to `$SEKISHO_GPU_ROOT/requests` on the box:

```sh
make score-set                                        # writes and checks fixtures/score-set/requests
rsync -av fixtures/score-set/requests/ USER@HOST:sekisho-gpu/requests/
```

```
requests/
  <name>.req       one request file per withdrawal: codec.request_file_bytes(...), exactly 4 x (T + 2) = 4,104 bytes
  expected.tsv     one line per request: name <TAB> expected <TAB> prove   (lines starting with # are skipped)
  tokens.json      T, verdict_ids.CLEAN, verdict_ids.SUSPICIOUS, end_id; score_set.py writes these keys from fixtures/template/template.json
  sha256sums.txt   optional: sha256sum output for the .req files, checked if present
  set.tsv          each row's class and features; 40_score.sh needs it for the pass criterion below
```

- `<name>`: 1 to 64 of `A-Z a-z 0-9 _ -`, the names that `cp_prove -in` takes (prover/prover/arguments.h, `-in`).
- `expected`: `CLEAN` or `SUSPICIOUS`, the verdict the scenario should get. `SUSPICIOUS` is the gate's `Verdict.Suspicious`. The prompt's word for it is FLAG, token 72986, which `tokens.json` gives as `verdict_ids.SUSPICIOUS`. The scripts compare ids, never words.
- `prove`: `yes` for requests to prove (D1 and the five D2 withdrawals), `no` for score-only rows.
- Every request is layout A: `e = r + 2 < T`, the verdict token at `P = r + 1`, the end token at `P + 1`, the same `r` for all. A `prove=yes` request must hold its expected verdict.
- The scorer ignores the verdict that a request holds. It feeds the window and reads the model's own choice at `P` and `P + 1`. A request is proved only if the model chose exactly the tokens it holds. Exact match accepts nothing else (integrations/vllm/integer_model/README.md lines 166-169).

**The domain.** `SEKISHO_SCORE_SET_DOMAIN=sepolia` makes `hf/stage.sh` stage the Sepolia set (`cd pipeline && uv run python -m sekisho.score_set build --domain sepolia`, lists in `fixtures/score-set/sepolia`). Its scenario rows are bound to chain 11155111 and to the CREATE3 gates of `fixtures/scenarios/sepolia` ([SPEC § 8](../../docs/SPEC.md#8-deployment)), so its proofs serve the Sepolia demo and a local fork of Sepolia. The default, `anvil`, is the devnet set of M3. `STAGE-INFO` records the domain.

**The set.** By default `hf/stage.sh` stages only the six `prove=yes` rows: D1 and D2 from the scenario fixtures, and D2's four earlier withdrawals (owner decision, 2026-12-04). `SEKISHO_STAGE_ALL=1` stages all 106 requests ([fixtures/score-set/README.md](../../fixtures/score-set/README.md)): the six, then 100 seeded synthetic withdrawals whose features come from replaying a small history through the gate's feature rules: 44 ordinary (class clean), 40 drains (class drain) and 16 ambiguous. D1 and D2 come first, so their answers show early in the log. Each row took about 10.3 s after the load on the 2026-12-04 H200 run, plus a second full-window call for each row whose request holds the other verdict than the model's. That call checks the range conditions on the request the model's own answer makes, the one that would be proved.

**Pass criterion for M1 check 5.** The criterion is in [fixtures/score-set/README.md](../../fixtures/score-set/README.md#pass-criterion-for-m1-check-5): D1 CLEAN and D2 FLAG, each followed by `<|eot|>`; a verdict word and `<|eot|>` on every row with no range condition failing; at least 90 % right in each clear class. The owner set the pass mark to 0.9 for the 2026-12-04 session. `40_score.sh` applies it after scoring, with `pipeline/sekisho/score_set.py evaluate` on the box's `requests/set.tsv`. A pass writes `score/run.N/m1-check5.pass`, with the sha256 of the scores and the set. `50_prove.sh` refuses to prove without that file, or if the scores or `requests/set.tsv` changed since. Check 5 passes only if the criterion holds. The template then freezes, in the same change that records the result, and the proofs of step 8 use the frozen template.

**Prove more than D1 and D2 in the same session.** Proofs cost about one minute each once the machine runs. A second session costs a commitment, a download and a load again. The domain separator binds a proof to one chain id, gate address and withdrawal id (SPEC § 2.3). So D1 and D2 for Anvil do not serve Sepolia (M6). If the Sepolia gate address and the withdrawal ids and features of the scripted run can be fixed in advance, add those requests too, plus a few spare withdrawal ids. One batch takes up to 64 requests.

## Step by step

Times are upstream's figures, rounded up, unless they say "ours" (an estimate).

| # | Where | Command | Time | Stop if |
|---|---|---|---|---|
| 0 | your machine | `python3 scripts/gpu/reqtool.py check REQUESTS_DIR` | seconds | it fails |
| 1 | box, as root | `bash scripts/gpu/01_root_setup.sh` (packages, gcc 13, user `sekisho`) | 5 min (ours) | |
| 2 | box, as `sekisho`, in `tmux` | copy the whole repository (`40_score.sh` runs `pipeline/sekisho/score_set.py`) and the requests; `export SEKISHO_GPU_ROOT=$HOME/sekisho-gpu SEKISHO_HOST_LABEL="Lucid, MACHINE_NAME"` | | |
| 3 | box | `scripts/gpu/00_provision_check.sh` | 1 min | **C1:** any FAIL. Stop and tell the machine's admin |
| 4 | tmux window 1 | `scripts/gpu/10_fetch_inputs.sh`: FlashProve at the pin, calibration inputs, then 232.1 GB of weights through `run.sh download` and `checksums` | 15 to 80 min at 300 to 50 MB/s (ours) | **C2:** a checksum differs |
| 5 | tmux window 2, once step 4 prints `ok FlashProve` | `scripts/gpu/20_build.sh`: nvcc 13.2.86, two Python 3.13 environments, `verifier/build.sh`, `prover/build.sh`, `weight_sums/build.sh`, the calibration set | build 29 min on 11 cores (examples/maverick/figures.txt line 29), plus about 15 min of installs (ours) | the build fails |
| 6 | box | `scripts/gpu/30_fit_and_commit.sh`: `run.sh needs`, `fit`, `commit`, `compare`, then upstream's own example `prove` | fit 5 to 6 min plus 127 s (figures.txt lines 19-20); `cp_commit` 39 to 43 min (guide/performance.md line 19; figures.txt line 23); prove 4 min | **C3:** `KL.bin` differs. **C4:** `compare` fails. **C5:** upstream's example is not accepted |
| 7 | box | `scripts/gpu/40_score.sh` (with `SEKISHO_SCORE_INBOX=1` to keep the model loaded for template revisions): scores every request, then applies the M1 check 5 pass criterion and, on a pass, writes `score/run.N/m1-check5.pass` | float64 check about 1 min; load 22 to 25 min (OPERATING.md line 37); about 5 to 16 s a request (ours, from 16.1 s per 1,024 positions in inference-proofs scoring on an H200) | **C6:** a `prove=yes` request is not answered as expected, or the pass criterion fails |
| 8 | box | `scripts/gpu/50_prove.sh`. It proves nothing without the pass file of step 7 for the current `requests/set.tsv` and scores | start-up 68 to 79 s, then about 59 s a request at batch 1 (guide/performance.md lines 10, 19) | `cp_prove` exits non-zero, or a request gets `.failed` |
| 9 | box | `scripts/gpu/60_verify_and_negative.sh` | about 21 s a call on one thread (guide/performance.md line 23), seven calls a proof | **C7:** a proof is not accepted, or an altered copy is accepted |
| 10 | box | `scripts/gpu/70_collect.sh --destroy-isk` | 1 min | |
| 11 | your machine | `rsync -av USER@HOST:sekisho-gpu/collect/sekisho-gpu-*.tar* .` then `sha256sum -c *.tar.sha256` | minutes | the sum differs |
| 12 | box | hand the machine back: tell the admin the session is over, and delete `$SEKISHO_GPU_ROOT` unless the admin wants the 232.1 GB of weights kept for a later session. On a rented fallback, release the machine in the provider console and confirm that billing stopped | | |

Each script is idempotent where it can be. Run it again after a fix, and it skips what is done. Each writes its timings to `$SEKISHO_GPU_ROOT/state.env`. Run `70_collect.sh` before you hand the machine back, even after a failed checkpoint. The logs are the record.

### Checkpoints

- **C1. The machine is wrong.** Missing memory, a GPU other than an H100 or H200 (an H200 passes with a warning), fewer than 24 CPUs, a blocked `madvise`, or root only and no way to add a user. Stop, and tell the machine's admin which check failed. On a rented fallback, release it within minutes: most of the cost comes later.
- **C2. A weight file has another sha256.** Do not continue on it. `run.sh download` resumes partial files and never replaces a complete one. Delete the bad file and run step 4 again.
- **C3. `KL.bin` differs from `expected.txt`.** `run.sh fit` stops by itself. No later stage accepts other scales (README.md lines 239-245). First reinstall the pinned packages (delete `venv-fp/.sekisho-done`, run step 5) and run step 6 again: it writes a new `fit.N`. If it still differs, stop and ask the owner. There are two options. (a) Try another H100 or H200 host. (b) Commit to our own fit. The commitment ID is then ours, not the published one. Anyone can still rebuild it from the weights, our published configuration files and the published seed (docs/COMMITMENT.md). Option (b) changes what we can claim, so it needs the owner. `SEKISHO_FIT_DIFFERS` carries the owner's choice into `30_fit_and_commit.sh`: `stop` (the default) copies the fit's files to `logs/fit-differs/`, writes `logs/fit-differs.txt` and exits 4. `own` runs option (b) without patching `run.sh`, whose later stages accept only the published `KL.bin`: in `$SEKISHO_GPU_ROOT/own` it repeats `run.sh`'s planning call of `cp_verify`, its `cp_commit` flags with the published seed, and its example proof checked against our ID. It writes the digests and the ID to `logs/commitment-source.txt`, marked "own fit, not FlashProve's published ID", and `COMMITMENT_SOURCE=own` to `state.env`. `70_collect.sh` carries both. `SEKISHO_REFIT=1` fits again instead of reusing a fit that differs.
- **C4. `compare` fails although `KL.bin` matched.** The fitted lines of `policy.txt` differ (run.sh lines 1612-1620). Stop and collect. Do not use this commitment for Sekisho without the owner.
- **C5. Upstream's example proof fails.** The setup is broken, not our requests. Stop and collect.
- **C6. M1 check 5 fails.** Either the model does not give D1 CLEAN and D2 FLAG, each followed by the end token, or the pass criterion fails on the other rows (`score/run.N/evaluate.log`). Do not prove (MILESTONES M1: "if one fails, stop and ask"). If the codec owner is at hand and `40_score.sh` runs with `SEKISHO_SCORE_INBOX=1`, put a revised request set in `score/inbox/<name>/`, then `touch score/inbox/<name>/ready`. It is scored without reloading. Judge it with `python3 pipeline/sekisho/score_set.py evaluate score/inbox/<name>/scores.tsv score/inbox/<name>/set.tsv`. Create `score/inbox/stop` to end. To prove a revised set, freeze its template, replace `requests/` with it and run `40_score.sh` again: only that run writes the pass file `50_prove.sh` needs. This costs one more load. Otherwise collect and stop. The commitment from step 6 stays valid, because it does not depend on the template.
- **C7. A proof is rejected, or an altered input accepted.** Stop. Collect. Upload nothing.

## What to copy back, and what stays

`70_collect.sh` builds `collect/sekisho-gpu-<UTC time>.tar` with:

- `commitment/`: `commitment-id.txt`, `config/{policy.txt,KL.bin,layout.txt}`, `ivk/key.bin`, `ivk/leaf/0.bin`, `wsums.txt`, `fold.txt`, `cp_commit.log`, `public-seed.bin`;
- `requests/` (as proved), `scores/`, `proofs/` (`.proof`, `.y`, `cp_prove` logs and commands), `verify/` (every `cp_verify` log, `verify.tsv`), `upstream-example/`;
- `logs/` (build, `run.sh` stages, float64 check), `host.txt`, `state.env`, `SHA256SUMS`, `manifest-entries.json`.

It never copies `isk/` (2.15 GB, guide/performance.md line 21), the weights, the calibration set or the virtual environments. `--destroy-isk` deletes `isk/` after collecting. With the published seed anyone can regenerate it, so it is no secret. Moving it still serves no purpose. The weights stay on the machine.

The owner approved publishing the M3 proof release, once every proof passes `cp_verify` and every altered copy is refused (step 9, checkpoint C7). Both held on 2026-12-04. The release is [`m3-proofs-2026-12-04`](https://github.com/Lucid-Computing/sekisho/releases/tag/m3-proofs-2026-12-04). `fixtures/manifest.json` holds its entries: `manifest-entries.json` with flat asset names (`ivk/key.bin` became `ivk-key.bin`, `ivk/leaf/0.bin` became `ivk-leaf-0.bin`), each release URL, the verdict, the collected tar and `SHA256SUMS`. In any later session, upload nothing before C7 passes.

## Run as a Hugging Face Job

The owner has no H100. Hugging Face Jobs offers none either, so the session ran as one job on the flavor `h200x2`, from the owner's account, with its results in a private bucket on that account.

### What happened on 2026-12-04

The owner approved up to $60, `SEKISHO_FIT_DIFFERS=stop` and pass mark 0.9.

- **First job, `6b12d1525f905d980055da8b`.** It stopped at the provision check (C1) after 82 s, about $0.23, because of two bugs in our scripts. (1) The `madvise(MADV_WIPEONFORK)` probe used a shared mapping. Linux refuses that advice on shared memory with `EINVAL` on every machine, so the probe failed for a reason that says nothing about the sandbox. It now maps `MAP_PRIVATE`. (2) `nvidia-smi` was only on root's `PATH`, so the work account could not run it. `01_root_setup.sh` now links it into `/usr/local/bin`.
- **Second job, `6b12d23ddccc34da944de8c2`.** It passed every step, from 14:46:30 to 17:24:15 UTC (`steps.tsv`). Its timeout was 21,240 s, a ceiling of $59. The fit gave the published `KL.bin` and commitment ID ([docs/COMMITMENT.md](../../docs/COMMITMENT.md#our-run)). M1 check 5 passed on the six demo rows ([M1-results](../../docs/spikes/M1-results.md#check-5-scoring)). `cp_prove` proved all six in one batch, about 18.8 MB a proof. Native `cp_verify` accepted all six and refused all 36 altered copies (six per proof).
- **Cost.** Billed running time 9,473 s at $10.00 an hour, about $26.31, from the Hugging Face job record. With the first job, about $26.54 in all.
- **Results.** Private bucket `0xchqrles/sekisho-m3`, folder `run-20261204T144630Z`, with the collected tar `sekisho-gpu-20261204T172414Z.tar`.

The slow download from the Hub was the biggest cost: 1 h 28 min of the 2 h 38 min, about $15. About 105 GB arrived in the first 8 minutes, about 13 GB a minute. The other 128 GB took 80 minutes, about 1.6 GB a minute: near 2 GB a minute until 15:56 UTC, then under 1 GB a minute for the last 9 GB. Source: the job's "still to fetch" log lines, job `6b12d23ddccc34da944de8c2`, one a minute from 14:48:14 to 16:15:16 UTC, and its "download took 5293 s" line.

### Why h200x2

From `hf jobs hardware` (hf CLI 2.4.0), read on 2026-12-04:

| Flavor | GPU | Host memory | vCPU | Disk | $/hour | Fits? |
|---|---|---|---|---|---|---|
| **h200x2** | 2x H200 141 GB | 512 GB | 46 | 6000 GB | **10.00** | yes: compute capability 9.0, 512 GB of memory for `cp_commit`'s 330 GB |
| h200 | 1x H200 141 GB | 256 GB | 23 | 3000 GB | 5.00 | no: under 330 GB of memory, and under 24 CPUs |
| a100-large, a100x4, a100x8 | A100 80 GB | 142 to 1136 GB | 12 to 96 | | 2.50 to 20.00 | no: compute capability 8.0; `run.sh` takes 9.0 only |
| rtx-pro-6000, x2 to x8 | RTX PRO 6000 96 GB | 256 to 2048 GB | 23 to 184 | | 2.75 to 22.00 | no: not compute capability 9.0 |

The job uses one H200. The second stays idle: it is the price of the memory. `job.sh` sets `CUDA_VISIBLE_DEVICES` to the UUID of the first idle GPU of compute capability 9.0 with at least 80,000 MiB, for every step.

### Cost

$10.00 an hour for `h200x2` (`hf jobs hardware`, 2026-12-04; it also lists $0.1667 a minute). The job's `--timeout` is the hard ceiling: Hugging Face stops the job when it runs out. Ceiling = timeout x $10. The default timeout is 12 hours, so **at most $120**. The owner sets it with `SEKISHO_HF_TIMEOUT` (for example `6h` caps the job at $60).

**Hours.** Upstream's figures, at FlashProve `9e2bdd8`, unless they say "ours" (an estimate, not a measurement). Upstream measured on H100 hosts; an H200 may differ.

| Step | Time | Source |
|---|---|---|
| Root setup and provision check | about 10 min | ours |
| Download 232.1 GB | 15 to 80 min at 300 to 50 MB/s; measured 88 min (below) | ours |
| Build, at the same time as the download | 29 min on 11 cores, plus about 15 min of installs | examples/maverick/figures.txt (build_time); ours |
| `run.sh checksums` | about 10 min | ours: sha256 of 232 GB |
| Fit: `weight_sums`, then `calibrate.py` | 5 to 6 min, then 127 s | figures.txt (sums_time, calibrate_time) |
| `cp_commit` | 43 min | figures.txt (commit_time) |
| Upstream's example: `cp_prove`, `cp_verify` | 4 min, 22 s | figures.txt (prove_time, verify_time) |
| Score: load, then 6 requests (106 with `SEKISHO_STAGE_ALL=1`) | load 22 to 25 min; under 2 min (9 to 29 min for 106) | integrations/vllm/integer_model/OPERATING.md "Full size"; ours (step 7) |
| Prove 6 requests | 68 to 79 s, then about 59 s a request | guide/performance.md |
| Verify and negative controls | 42 calls of about 22 s, fewer with `-j` | figures.txt (verify_time) |
| Collect | about 2 min | ours |
| **In all** | **about 3 to 4 hours, so 3.5 to 5 hours with margin: $35 to $50** | ours |

### Measured on 2026-12-04

Hugging Face Jobs, flavor `h200x2`, job `6b12d23ddccc34da944de8c2`: one NVIDIA H200 (driver 595.112.13), Intel Xeon Platinum 8488C, a 512 GB container memory limit, the work directory on `overlayfs`. FlashProve `9e2bdd8`, Sekisho: the working tree on top of `346898e`, with all M3 code still uncommitted; the job ran a staged copy of `scripts/gpu`, `pipeline/sekisho/score_set.py` and `fixtures/score-set` (`STAGE-INFO`, staged 2026-12-04T14:46:17Z). Source: `steps.tsv`, `state.env` and the `run.sh` logs in the bucket folder `run-20261204T144630Z`. One run each, so no spread.

| Step | Measured | Upstream or our estimate (above) |
|---|---|---|
| Stage check, root setup, provision check, fetch | 41 s | about 10 min |
| Download 232.1 GB, then `checksums` | 5,293 s, then 193 s (step 5,488 s) | 15 to 80 min, then about 10 min |
| Build, alongside the download | 1,289 s (the three programs 1,194 s) | 29 min, plus about 15 min of installs |
| Fit | 323 s | 5 to 6 min, then 127 s |
| `cp_commit` | 1,763 s | 43 min |
| Fit and commit step, with `needs`, `compare` and upstream's example | 2,224 s | |
| Score: load, then 6 requests | 1,342 s step; load 1,215 s; about 10.3 s a request | load 22 to 25 min; 5 to 16 s a request |
| Prove 6 requests, one batch | 162 s | 68 to 79 s, then about 59 s a request |
| Verify and negative controls, 42 calls | 191 s | 42 calls of about 22 s |
| Collect | 1 s | about 2 min |
| **In all** | **9,465 s, 2 h 38 min** | 3.5 to 5 hours |

The bucket's storage is not priced here: the results are a few hundred MB. We did not check Hugging Face's storage price for them.

### The parts

| File | Runs | What it does |
|---|---|---|
| `hf/stage.sh OUT_DIR` | your machine | Copies only what the job needs into `OUT_DIR`: `scripts/gpu/`, `pipeline/sekisho/score_set.py`, the request set from `make score-set` (as `requests/`), `STAGE-INFO` (commit, dirty or not, date) and `MANIFEST` (sha256 of every file). It checks the request set with `reqtool.py` and against the committed lists, and refuses files that look like secrets (`.env`, keys, tokens). About 130 files, under 1 MB. It refuses a directory that was already submitted |
| `hf/launch.sh [--stage DIR] [--go]` | your machine | Prints the job, its cost ceiling and the commands below. Without `--stage` it stages into a new directory named with the UTC time. Without `--go` it asks `hf jobs run --dry-run`, which submits nothing and uploads nothing (huggingface_hub 2.4.0 `cli/jobs.py`: volumes are not synced in a dry run). `--go` needs `SEKISHO_ALLOW_HF_SPEND=yes`, `SEKISHO_FIT_DIFFERS` set, and a private bucket. It marks the directory as submitted (`DIR.launched`) and refuses to submit it twice |
| `hf/job.sh` | the job, as root | Checks that the staged files equal `MANIFEST` exactly, picks the work directory, runs `01_root_setup.sh`, checks the request set, then runs every numbered script as the user `sekisho` (see its header for the order). It retries a failed download up to 3 times, stops at the first failed checkpoint, copies the record to the bucket after every step and every 5 minutes, and collects before the timeout |
| `hf/pass_mark.sh` | the job | M1 check 5 at the owner's pass mark, on the scores `40_score.sh` just wrote. It writes or removes the pass file that `50_prove.sh` requires |
| `hf/summary.py` | the job | Writes `summary.json` |

**The image.** `nvidia/cuda:13.0.3-base-ubuntu24.04`, pinned by its index digest `sha256:7c7413a5…a5c1` (Docker Hub tag list, read 2026-12-04). Ubuntu 24.04 has gcc 13 in its own archive, which `01_root_setup.sh` installs. The NVIDIA base image sets `NVIDIA_VISIBLE_DEVICES` and `NVIDIA_DRIVER_CAPABILITIES=compute,utility`, so the container runtime mounts the host driver's `libcuda.so.1` and `nvidia-smi`. Its own CUDA runtime is not used: `20_build.sh` installs nvcc 13.2.86 from hash-locked packages, as on any host. HF Jobs refuses `NVIDIA_DISABLE_REQUIRE` as a reserved variable, so the image's own driver requirement (CUDA 13.0, driver 580 or later) applies: on an older driver the container does not start. That is the same floor `00_provision_check.sh` checks. `01_root_setup.sh` registers the driver's library with the loader if the runtime did not.

**Inside the container.** The job starts as root, with no systemd and no sudo. `01_root_setup.sh` installs the packages and creates the user `sekisho` and its work directory, on the file system with the most free space. `job.sh` runs every other step as that user with `runuser` and a clean environment. The weights come from the public `unsloth` repository on the Hub at the revision pinned in `lib.sh`, through `run.sh download`. No token goes into the job.

### Settings

| Variable | Values | Default | Decides |
|---|---|---|---|
| `SEKISHO_FIT_DIFFERS` | `own` or `stop` | none: `--go` refuses to start without it | what happens at checkpoint C3 (above). The owner decides |
| `SEKISHO_MIN_CLASS_ACCURACY` | 0.8 to 1 | 0.9 | the M1 check 5 floor per clear class. The owner decides; 0.8 allows 9 misses in 45 on the 106-row set (`SEKISHO_STAGE_ALL=1`) |
| `SEKISHO_HF_TIMEOUT` | `6h`, `12h`, ... | `12h` | the cost ceiling |
| `SEKISHO_DEADLINE_RESERVE_MIN` | whole minutes | 20 | how long before the timeout the job stops its step and collects what exists |
| `SEKISHO_HF_BUCKET` | `NAMESPACE/NAME` | `0xchqrles/sekisho-m3` | where the results go; must be private |

### Launch, watch, cancel, fetch

```sh
make score-set                                         # the request set
STAGE=/tmp/sekisho-stage-$(date -u +%Y%m%dT%H%M%SZ)    # a new directory for every launch
scripts/gpu/hf/stage.sh "$STAGE"                       # the staging directory
scripts/gpu/hf/launch.sh --stage "$STAGE"              # dry run: prints everything, submits nothing
hf buckets create 0xchqrles/sekisho-m3 --private       # once, after the owner's approval
SEKISHO_ALLOW_HF_SPEND=yes SEKISHO_FIT_DIFFERS=stop SEKISHO_MIN_CLASS_ACCURACY=0.9 \
  scripts/gpu/hf/launch.sh --stage "$STAGE" --go
```

The launch runs (with `STAGE` expanded):

```sh
hf jobs run --flavor h200x2 --timeout 12h --detach --name sekisho-m3 --label project=sekisho --label milestone=m3 \
  -v "$STAGE":/job:ro -v hf://buckets/0xchqrles/sekisho-m3:/out:rw \
  -e SEKISHO_FIT_DIFFERS=stop -e SEKISHO_MIN_CLASS_ACCURACY=0.9 -e SEKISHO_HF_FLAVOR=h200x2 \
  -e SEKISHO_HF_TIMEOUT_SECONDS=43200 -e SEKISHO_DEADLINE_RESERVE_MIN=20 \
  nvidia/cuda:13.0.3-base-ubuntu24.04@sha256:7c7413a56200486f71f181cad9310f6fd31b6bb21816ade15fc9c1e1e927a5c1 \
  bash /job/scripts/gpu/hf/job.sh
```

A local directory given with `-v` is first copied into the private bucket `<namespace>/jobs-artifacts`, which `hf` creates if it is missing (huggingface_hub `HfApi.sync_job_volume`). That is the staging directory, under 1 MB. The folder there is named from the local path and this machine's name, and `hf` never deletes old files in it (huggingface_hub 2.4.0, `_derive_job_volume_name`; `sync_bucket` with `delete=False`). So stage into a new directory for every launch. `stage.sh` and `launch.sh` refuse a directory that was already submitted, and `job.sh` stops at once if the files it sees differ from `MANIFEST`.

- Watch: `hf jobs logs -f JOB_ID` streams the job's output. `hf jobs inspect JOB_ID` gives its state. The bucket's `latest-run.txt` names the run; `hf buckets cp hf://buckets/0xchqrles/sekisho-m3/RUN/progress.log -` prints the progress log, at most 5 minutes old.
- Cancel: `hf jobs cancel JOB_ID`. Billing stops with the job. The logs up to the last copy stay in the bucket.
- Fetch: `hf buckets sync hf://buckets/0xchqrles/sekisho-m3/RUN ./m3-RUN`, then `sha256sum -c sekisho-gpu-*.tar.sha256`.

### What lands in the bucket

`latest-run.txt`, and per run `run-<UTC time>/`:

| Path | What |
|---|---|
| `progress.log` | one line per event, with UTC times |
| `steps/<step>.log`, `steps.tsv` | each step's whole output; each step's exit status, start and seconds |
| `summary.json` | status (`running`, `passed`, `failed`, `stopped-fit-differs`, `deadline`, `killed`), the step reached, durations, the commitment ID and whether it is FlashProve's published one or our own, the scoring summary and pass mark, each proof's name, size and sha256, every `cp_verify` result |
| `gpu-logs/` | the scripts' `logs/`: build, every `run.sh` stage, `commitment-source.txt`, and after C3 `fit-differs.txt` and `fit-differs/` (the fit's `policy.txt`, `KL.bin`, `layout.txt`, `wsums.txt`, `fold.txt`) |
| `state.env` | the scripts' recorded values and times |
| `public/` | the public outputs as soon as each exists: `commitment-id.txt`, `commitment-source.txt`, `config/` (`policy.txt`, `KL.bin`, `layout.txt`) and `ivk/` after the commitment; each `.proof` and `.y` after `50_prove.sh`; `verify.tsv` after `60_verify_and_negative.sh` |
| `sekisho-gpu-<time>.tar`, `.tar.sha256` | `70_collect.sh`'s tar ([What to copy back](#what-to-copy-back-and-what-stays)), once the commitment exists |

The job copies these after every step and every 5 minutes, so a failure still leaves the record. It never copies `isk/`, the weights or the environments, and it deletes `isk/` at the end, also after a failure.

**The deadline.** Hugging Face stops the job at its timeout. A stop signal leaves too little time to collect. So `job.sh` keeps its own deadline: the timeout (`HF_JOB_TIMEOUT`, which Hugging Face sets in the container; else `SEKISHO_HF_TIMEOUT_SECONDS` from `launch.sh`) minus `SEKISHO_DEADLINE_RESERVE_MIN` (20 minutes), counted from its own start. At the deadline it stops the running step, runs `70_collect.sh` if a commitment exists, copies the tar and ends with status `deadline`. `HF_JOB_TIMEOUT` counts from the start of the attempt, image pull included (huggingface_hub docs, "Built-in Environment Variables"); the reserve also covers that.

Exit status: 0 every step passed; 4 C3 with `stop`; 2 a wrong setting or no writable bucket; 124 the deadline came first; otherwise the failed step's own status.

### H200 and container caveats

- **Upstream never measured an H200.** `run.sh` accepts it, because it checks compute capability 9.0 and memory, not the name. The fit's float32 rounding may differ on it (run.sh lines 1499-1504). On 2026-12-04 it did not: our one H200 run gave the published `KL.bin`. One run is one data point. If `KL.bin` differs (C3), `SEKISHO_FIT_DIFFERS` decides. With `own`, the commitment ID is ours: "anyone can rebuild it" holds only in meaning 2 of docs/COMMITMENT.md.
- **The H200 has 141 GB.** FlashProve sizes its GPU memory for 80 GB (`-memory lean`). We expect the extra memory to go unused; nobody measured it.
- **What the 2026-12-04 job found.** Driver 595.112.13; `madvise(MADV_WIPEONFORK)` allowed (with the `MAP_PRIVATE` probe); a 512 GB container memory limit, 511 GB available; the work directory on `overlayfs` with 29,411 GB free, which the provision check warns about but which worked. These can change between jobs, so the checks below still run every time.
- **Checked at the start of every job.** The driver version (580 or later needed), whether the container lets `madvise(MADV_WIPEONFORK)` through (gVisor blocks it), the container's memory limit, and which file system holds the 6000 GB. The Hugging Face docs give the disk's size (`HF_JOB_DISK_GB`) but not its mount point. `job.sh` puts the work directory on the local file system with the most free space among all mounts, and logs every candidate and `HF_JOB_DISK_GB` in `steps/root-setup.log`. It stops there if the best one has under 300 GB free. `00_provision_check.sh` checks all four within the first minutes. If one fails, the job stops at C1 for well under $5.
- **Downloads.** `run.sh download` gives up on any HTTP error, even a passing 503 (run.sh lines 1287-1302). `job.sh` runs the download up to 3 times; a new call resumes partial files. A checksum mismatch (C2, exit 5 of `10_fetch_inputs.sh`) is never retried.
- **Times.** The estimates above come from H100 hosts. Our measured H200 times are in [Measured on 2026-12-04](#measured-on-2026-12-04). The download from the Hub inside the job averaged about 2.6 GB a minute (232.1 GB in 5,293 s): about 105 GB in the first 8 minutes, then about 1.6 GB a minute for the other 128 GB (the job's "still to fetch" log lines, job `6b12d23ddccc34da944de8c2`).

## Cost estimate (fallback only)

This applies only if the Hugging Face Job is not possible and the session must run on a rented machine.


**Prices.** On-demand list prices, read from the providers' pages on 2026-12-04. They exclude tax. Check them again on the day.

| Offer | GPUs | Host memory | vCPUs | Local disk | Meets 330 GB? | $/hour | Source |
|---|---|---|---|---|---|---|---|
| **Lambda 2x H100 SXM** | 2 | 450 GiB (483 GB) | 52 | 5.5 TiB SSD | yes | 9.58 | [lambda.com/pricing](https://lambda.com/pricing) |
| Lambda 1x H100 SXM | 1 | 225 GiB | 26 | 2.75 TiB | **no** | 4.89 | same |
| RunPod H100 SXM, Secure Cloud | per GPU | 125 GB per GPU | 20 per GPU | container disk plus volume | with 3 GPUs (375 GB) or 4 (500 GB) | 4.39 per GPU: 13.17 (3x), 17.56 (4x) | [runpod.io/pricing](https://www.runpod.io/pricing) |
| RunPod H100 PCIe, Secure Cloud | per GPU | 188 GB per GPU | 16 per GPU | as above | with 2 GPUs (376 GB), but PCIe (C3 risk) | 2.89 per GPU: 5.78 (2x) | same |
| Lambda 8x HGX H100 | 8 | 1,800 GiB | 208 | 22 TiB | yes | 36.72 | lambda.com/pricing |
| Nebius HGX H100 | per GPU | 200 GB per GPU | 16 per GPU | not listed | with 2 or more GPUs, if offered; else the 8-GPU VM | 4.50 per GPU: 36.00 (8x) | [nebius.com/prices](https://nebius.com/prices) |
| AWS p5.48xlarge | 8 | 2 TiB | 192 | 8 x 3.84 TB NVMe | yes | 55.04 (us-east-1, third-party listings; AWS's page shows no price) | [aws.amazon.com/ec2/instance-types/p5](https://aws.amazon.com/ec2/instance-types/p5/), [instances.vantage.sh](https://instances.vantage.sh/aws/ec2/p5.48xlarge) |
| AWS p5.4xlarge | 1 | 256 GiB | 16 | 3.84 TB | **no** | | same |
| Hyperstack H100 SXM | 1 | up to 240 GB | 24 | not listed | **no** (no multi-GPU flavor listed) | 3.84 | [hyperstack.cloud/gpu-pricing](https://www.hyperstack.cloud/gpu-pricing) |
| Vast.ai H100 | marketplace | a share of the host's memory in proportion to the GPUs rented | varies | varies | only on rare hosts | no H100 SXM offers listed on 2026-12-04 | [vast.ai/pricing](https://vast.ai/pricing/gpu/H100-SXM), [docs.vast.ai](https://docs.vast.ai/documentation/instances/docker-environment) |

RunPod's memory per pod is our reading of its per-GPU figures. We have not confirmed it on a multi-GPU pod. RunPod and Vast.ai run your session inside a container as root. Step 1 must then add a user inside the container, and the provision check tests `madvise`.

**Hours.** "Ours" means our estimate from the upstream figures above. It is not a measurement.

| Phase | Low | Expected | High | Basis |
|---|---|---|---|---|
| Provision, root setup, provision check | 0.2 | 0.3 | 0.5 | ours |
| Download 232.1 GB, with the build in parallel | 0.5 | 0.75 | 1.3 | 50 to 300 MB/s (ours); build 29 min on 11 cores (figures.txt) |
| `checksums` | 0.1 | 0.15 | 0.2 | ours: sha256 of 232 GB |
| `needs` and `fit` | 0.15 | 0.25 | 0.5 | figures.txt lines 19-20 |
| `commit` | 0.65 | 0.75 | 1.2 | 2,307 to 2,344 s timed (guide/performance.md line 95); 43 min (figures.txt); "some runs took longer" |
| `compare` and upstream's example proof | 0.1 | 0.1 | 0.15 | figures.txt line 27 |
| Score about 100 requests | 0.5 | 0.75 | 1.25 | load 22 to 25 min (OPERATING.md); 5 to 16 s a request (ours) |
| Prove 4 to 8 requests | 0.1 | 0.15 | 0.3 | 68 to 79 s start, 59 s a request |
| Verify and negative controls | 0.1 | 0.15 | 0.3 | 21 s a call, 7 calls a proof |
| Collect and copy back (about 200 MB) | 0.1 | 0.1 | 0.2 | ours |
| One retry (a second fit, or a template revision through the inbox) | 0 | 0 | 1.5 | ours |
| **Subtotal** | **2.5** | **3.45** | **7.4** | |
| **Billed, with margin** (expected +30 %, high rounded up) | **2.5** | **4.5** | **8** | |

**Cost.**

| Offer | Low (2.5 h) | Expected (4.5 h) | High (8 h) |
|---|---|---|---|
| **Lambda 2x H100 SXM, $9.58/h** | **$24** | **$43** | **$77** |
| RunPod 3x H100 SXM, $13.17/h | $33 | $59 | $105 |
| RunPod 4x H100 SXM, $17.56/h | $44 | $79 | $140 |
| Nebius 8x HGX H100, $36.00/h | $90 | $162 | $288 |
| Lambda 8x HGX H100, $36.72/h | $92 | $165 | $294 |
| AWS p5.48xlarge, $55.04/h | $138 | $248 | $440 |

Downloads from Hugging Face cost nothing. Copying back is about 200 MB. We did not check each provider's egress price; at that size it should be negligible.

**Recommendation.** Lambda on-demand **2x H100 SXM**: $9.58/h, 450 GiB of host memory, 52 vCPUs, 5.5 TiB local SSD. It is a full VM, so we can add an ordinary user and nothing blocks `madvise`, and it is SXM like upstream's hosts. The second GPU stays idle. That is the price of the memory. Fallback: RunPod Secure Cloud with 3 or 4 H100 SXM. If a rented machine is needed, ask the owner to approve **up to $100**, about 10 hours on the recommended offer.

## Files

| File | What it does |
|---|---|
| `lib.sh` | Pins (FlashProve commit and archive sha256, weight and calibration sha256s, published digests), paths, helpers |
| `01_root_setup.sh` | As root: OS packages, gcc 13, the session user |
| `00_provision_check.sh` | Checks the machine. Writes nothing |
| `10_fetch_inputs.sh` | FlashProve at the pin, calibration inputs, weights, all checked by sha256 |
| `20_build.sh` | nvcc 13.2.86, two Python 3.13 environments, the three programs, the calibration set |
| `cuda-requirements.txt` | Hash-locked CUDA 13.2.2 packages, copied from [inference-proofs](https://github.com/ai-verification-observatory/inference-proofs) `systems/flashprove` (Apache-2.0) |
| `30_fit_and_commit.sh` | `run.sh` stages `needs`, `fit`, `commit`, `compare`, `prove` |
| `40_score.sh`, `score_requests.py` | M1 check 5: score with the integer model, then apply the pass criterion (`pipeline/sekisho/score_set.py evaluate`) |
| `50_prove.sh` | `cp_prove` on our requests, only after M1 check 5 passed |
| `60_verify_and_negative.sh` | `cp_verify` on each proof, then six altered copies that must be rejected |
| `70_collect.sh` | Tar, sha256 list, manifest entries |
| `reqtool.py` | Checks, reads and alters request files. Standard library only |
| `hf/` | The session as one Hugging Face Job: `stage.sh`, `launch.sh`, `job.sh`, `pass_mark.sh`, `summary.py` ([Run as a Hugging Face Job](#run-as-a-hugging-face-job)) |

## Sources

FlashProve at `9e2bdd8ff5bf9c62f18263d7dac189b0400b260c`: `examples/maverick/{README.md,run.sh,expected.txt,figures.txt,weights.sha256,public-seed.bin}`, `guide/performance.md`, `docs/service.md` ("One batch without a spool directory", options), `docs/verifying.md` ("The request and the token file", "Run the check", "When to accept"), `docs/operators-duties.md` ("Public weights"), `docs/what-is-not-hidden.md` ("The option -public-weights"), `prover/docs/build.md`, `scales/make_calibration_set.py`, `integrations/vllm/integer_model/{README.md,OPERATING.md,examples/score_reply.py,integer_model/model.py}`, `prover/prover/arguments.h`.

[ai-verification-observatory/inference-proofs](https://github.com/ai-verification-observatory/inference-proofs) (Apache-2.0), checkout at `4295b2d` (the files used last changed in `a57124b`, 2026-11-11): `systems/flashprove/{README.md,Dockerfile,inputs.lock,cuda-requirements.txt,entrypoint}`, `workloads/fp-maverick-w1024-b1.yaml`. We reused its pinned calibration inputs (ungated tokenizer copies with Meta's sha256), the archive digest of the pin, the CUDA lock file and its integer-model folder layout. Unlike that adapter, we keep `-public-weights`, as upstream's Maverick script does.
