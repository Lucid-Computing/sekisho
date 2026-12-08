#!/usr/bin/env bash
# Proves our own requests (D1, D2 and any other prove=yes row that the integer model answered as
# the request says) against the commitment from 30_fit_and_commit.sh, with cp_prove's one-batch
# form (docs/service.md "One batch without a spool directory"):
#   HOME=... TMPDIR=... cp_prove -isk ISK -public-weights examples/maverick/public-seed.bin \
#     -in IN -out OUT -in-step K -memory lean
# which is run.sh's own prove call (examples/maverick/run.sh lines 1656-1657) with our requests in
# IN. -in holds files <name>.req without a nonce, at most 64 (the parameter file's slots line); for
# each, cp_prove writes OUT/<name>.y and OUT/<name>.proof, or OUT/<name>.failed. cp_prove checks no
# proof: 60_verify_and_negative.sh does. Under -public-weights upstream asks to batch other people's
# requests one per batch; all of these are ours (docs/operators-duties.md "Proofs under
# -public-weights").
# Timing (guide/performance.md): start-up 68 to 79 s, then about 59 s a request at -in-step 1.
# SEKISHO_PROVE_SEPARATE=1 runs one cp_prove call per request instead (more start-ups, one leaf
# batch each). SEKISHO_IN_STEP=K proves K requests per pass over the weights (default 1, as run.sh).
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
need_not_root
state_load
[ -n "${SCORE_DIR:-}" ] || die "no score recorded: run 40_score.sh first"
[ -n "${ISK_DIR:-}" ] || die "no commitment recorded: run 30_fit_and_commit.sh first"
mkdir -p "$PROVE" "$LOGS"
seed=$FP/examples/maverick/public-seed.bin
check_sha256 "$seed" "$PUBLIC_SEED_SHA256"

# M1 check 5 must have passed on this score run, for this request set (40_score.sh, step 4).
pass_file=$SCORE_DIR/m1-check5.pass
[ -f "$pass_file" ] || die "no $pass_file: M1 check 5 has not passed (40_score.sh, checkpoint C6). Prove nothing"
grep -qx 'm1_check5 PASS' "$pass_file" || die "$pass_file does not record a pass"
for pair in "scores_sha256:$SCORE_DIR/scores.tsv" "set_sha256:$REQUESTS/set.tsv"; do
  key=${pair%%:*} file=${pair#*:}
  want=$(awk -v k="$key" '$1 == k {print $2}' "$pass_file")
  have=$(sha256sum "$file" | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$have" ] || die "$file differs from the one M1 check 5 passed on ($pass_file): score this request set again"
done

# The rows to prove: prove=yes, answered as expected, the request holds that answer, no range fault.
mapfile -t names < <(awk -F'\t' 'NR > 1 && $3 == "yes" && $10 == "yes" && $9 == "yes" && $11 == "yes" {print $1}' "$SCORE_DIR/scores.tsv")
mapfile -t wanted < <(awk -F'\t' 'NR > 1 && $3 == "yes" {print $1}' "$SCORE_DIR/scores.tsv")
[ "${#wanted[@]}" -gt 0 ] || die "no request is marked prove=yes"
[ "${#names[@]}" -eq "${#wanted[@]}" ] || die "only ${#names[@]} of ${#wanted[@]} prove=yes requests passed the score; see $SCORE_DIR/scores.tsv (checkpoint C6)"
[ "${#names[@]}" -le 64 ] || die "${#names[@]} requests: one batch takes at most 64; split the directory"
say "to prove: ${names[*]}"

in_step=${SEKISHO_IN_STEP:-1}
[[ $in_step =~ ^([1-9]|1[0-6])$ ]] || die "SEKISHO_IN_STEP must be 1 to 16"

prove_batch() { # RUNDIR NAME...
  local run=$1
  shift
  mkdir -m 700 "$run" "$run/in" "$run/home" "$run/tmp"
  local name
  for name in "$@"; do
    cp "$REQUESTS/$name.req" "$run/in/$name.req"
  done
  (cd "$run/in" && sha256sum ./*.req) >"$run/requests.sha256"
  local k=$in_step
  if [ "$k" -gt "$#" ]; then k=$#; fi
  need_gpu_idle
  need_memory_gb "$PROVE_MEMORY_GB" cp_prove
  local start
  start=$(date +%s)
  printf '%s\n' "HOME=$run/home TMPDIR=$run/tmp $FP/prover/build/hc/cp_prove -isk $ISK_DIR -public-weights $seed -in $run/in -out $run/out -in-step $k -memory lean" >"$run/command.txt"
  HOME=$run/home TMPDIR=$run/tmp logged "$run/cp_prove.log" \
    "$FP/prover/build/hc/cp_prove" -isk "$ISK_DIR" -public-weights "$seed" \
    -in "$run/in" -out "$run/out" -in-step "$k" -memory lean ||
    die "cp_prove exited non-zero (last line: $(tail -1 "$run/cp_prove.log")). Hand out nothing from $run/out; read docs/faults.md before starting again"
  echo "$(($(date +%s) - start))" >"$run/seconds.txt"
  for name in "$@"; do
    [ ! -e "$run/out/$name.failed" ] || die "$name got no proof ($run/out/$name.failed): the integer model and cp_prove disagree, or a range condition failed"
    [ -s "$run/out/$name.proof" ] && [ -f "$run/out/$name.y" ] || die "$name: no proof file in $run/out"
    say "proof: $run/out/$name.proof ($(stat -c %s "$run/out/$name.proof") bytes)"
  done
}

n=1
while [ -e "$PROVE/run.$n" ]; do n=$((n + 1)); done
run=$PROVE/run.$n
start=$(date +%s)
if [ "${SEKISHO_PROVE_SEPARATE:-0}" = 1 ]; then
  mkdir -m 700 "$run"
  for name in "${names[@]}"; do prove_batch "$run/$name" "$name"; done
else
  prove_batch "$run" "${names[@]}"
fi
state_set PROVE_DIR "$run"
state_set PROVE_SEPARATE "${SEKISHO_PROVE_SEPARATE:-0}"
state_set PROVE_SECONDS "$(($(date +%s) - start))"
say "done: ${#names[@]} proofs in $run. Wait for cp_prove to exit fully, then 60_verify_and_negative.sh"
