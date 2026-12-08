#!/usr/bin/env bash
# M1 check 5: score the template on the staged requests with the committed integer model
# (not the 16-bit model), without proofs. Input: the request directory (README.md, "The request
# directory"), default $SEKISHO_GPU_ROOT/requests. Steps:
#   1. check the directory (reqtool.py check), before anything long;
#   2. the package's float64 check on this GPU: every test must pass and none be skipped
#      (integrations/vllm/integer_model/OPERATING.md "Check that float64 products are exact");
#   3. load the weights once (22 to 25 minutes with every tensor verified: OPERATING.md
#      "Full size") and score every request (score_requests.py);
#   4. apply the M1 check 5 pass criterion (fixtures/score-set/README.md) with
#      pipeline/sekisho/score_set.py evaluate, against requests/set.tsv. A pass writes
#      run.N/m1-check5.pass, which 50_prove.sh requires.
# With SEKISHO_SCORE_INBOX=1 the model stays loaded and scores each new SUBDIR of
# $SEKISHO_GPU_ROOT/score/inbox once SUBDIR/ready exists, until score/inbox/stop exists.
# The loader pins about 238 GB of host memory and up to 36 GB of GPU memory; it must exit before
# 50_prove.sh. Exit 0 if every prove=yes request is answered as expected and the criterion passes;
# 3 if not (checkpoint C6).
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
need_not_root
state_load
[ -n "${CONFIG_DIR:-}" ] || die "no fit recorded: run 30_fit_and_commit.sh first"
mkdir -p "$SCORE" "$LOGS"

"$VENV_IM/bin/python" -B "$HERE/reqtool.py" check "$REQUESTS" || die "the request directory $REQUESTS is not usable"
evaluator=$HERE/../../pipeline/sekisho/score_set.py
[ -f "$REQUESTS/set.tsv" ] || die "no $REQUESTS/set.tsv: the pass criterion needs it (make score-set writes it)"
[ -f "$evaluator" ] || die "no $evaluator: copy the whole repository to the box (step 2)"

need_gpu_idle
log=$LOGS/float64-check.log
(cd "$FP/integrations/vllm/integer_model" &&
  INTEGER_MODEL_TEST_DEVICE=cuda logged "$log" "$VENV_IM/bin/python" -B -m pytest -p no:cacheprovider -rs tests/test_arithmetic_edges.py) ||
  die "the float64 check failed: do not use this GPU for the integer model ($log)"
summary=$(grep -E '(passed|failed|skipped|error)' "$log" | tail -1)
if [[ $summary == *failed* || $summary == *skipped* || $summary == *error* || $summary != *passed* ]]; then
  die "float64 check: '$summary': every test must pass and none be skipped"
fi
say "ok float64 check: $summary"

need_memory_gb "$SCORE_MEMORY_GB" "the integer model"
n=1
while [ -e "$SCORE/run.$n" ]; do n=$((n + 1)); done
run=$SCORE/run.$n
mkdir -p "$run"
args=(--model-dir "$run/model" --fit-config "$CONFIG_DIR" --weights "$F" --requests "$REQUESTS"
  --out "$run" --kl-sha256 "$PUBLISHED_KL_SHA256" --wsums-sha256 "$PUBLISHED_WSUMS_SHA256")
if [ "${SEKISHO_SCORE_INBOX:-0}" = 1 ]; then args+=(--inbox "$SCORE/inbox"); fi
start=$(date +%s)
set +e
"$VENV_IM/bin/python" -B "$HERE/score_requests.py" "${args[@]}" 2>&1 | tee "$run/score.log"
status=${PIPESTATUS[0]}
set -e
state_set SCORE_SECONDS "$(($(date +%s) - start))"
state_set SCORE_DIR "$run"
cp "$REQUESTS/expected.tsv" "$REQUESTS/set.tsv" "$run/"
case $status in
0 | 3) ;;
*) die "score_requests.py failed with status $status (see $run/score.log)" ;;
esac

# M1 check 5: the pass criterion. Run even after status 3, so the log holds the whole picture.
set +e
"$VENV_IM/bin/python" -B -I "$evaluator" evaluate "$run/scores.tsv" "$run/set.tsv" \
  --pass-file "$run/m1-check5.pass" 2>&1 | tee "$run/evaluate.log"
verdict=${PIPESTATUS[0]}
set -e
[ "$status" = 0 ] || die "a request marked prove=yes is not answered as expected (see $run/scores.tsv). Checkpoint C6 in scripts/gpu/README.md"
case $verdict in
0) say "done: M1 check 5 passes ($run/m1-check5.pass). Freeze the template, then 50_prove.sh" ;;
3) die "M1 check 5 fails on the pass criterion (see $run/evaluate.log). Checkpoint C6 in scripts/gpu/README.md" ;;
*) die "score_set.py evaluate failed with status $verdict (see $run/evaluate.log)" ;;
esac
