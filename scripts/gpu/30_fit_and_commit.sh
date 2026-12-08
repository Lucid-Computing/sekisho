#!/usr/bin/env bash
# Rebuilds FlashProve's published commitment to the public 4-bit Maverick weights, with upstream's
# own script, stage by stage (examples/maverick/README.md "The stages"):
#   needs      checks the machine (nothing written)
#   checksums  the five weight files against weights.sha256 (skipped if 10_fetch_inputs.sh did it)
#   fit        bin/weight_sums, scales/calibrate.py on the GPU, scales/words_to_policy.py; stops
#              unless wsums.txt and KL.bin have the digests in expected.txt
#   commit     cp_commit -weights F -config fit.N/config -M 1 -ivk -isk
#              -public-weights examples/maverick/public-seed.bin   (run.sh lines 107, 1569-1570)
#   compare    the commitment ID and the digests of key.bin and leaf/0.bin against expected.txt
#   prove      (optional, SEKISHO_UPSTREAM_PROVE=1, the default) upstream's own example request,
#              proved and checked with cp_verify against the published ID: a 4-minute end-to-end
#              check of the setup before we prove our own requests
# Expected time: fit about 10 minutes, cp_commit 39 to 43 minutes (guide/performance.md;
# examples/maverick/figures.txt). Run inside tmux. Idempotent: finished stages are skipped.
#
# If KL.bin differs from expected.txt (checkpoint C3), SEKISHO_FIT_DIFFERS decides:
#   stop (default)  record the fit's digests and files in logs/fit-differs*, exit 4
#   own             commit to our own fit. run.sh cannot: its commit, compare and prove take only a
#                   fit whose KL.bin has the published digest (fitted(), run.sh lines 849-861). So
#                   this script repeats run.sh's own calls without patching it, outside its work
#                   directory, in $SEKISHO_GPU_ROOT/own: the planning call of cp_verify (plan(),
#                   lines 1195-1205); cp_commit with run.sh's flags (lines 1569-1570) and the
#                   published seed; then upstream's example request proved and checked against our
#                   ID (stage_prove(), lines 1656-1670). It records the digests and the ID in
#                   logs/commitment-source.txt and COMMITMENT_SOURCE=own in state.env. The ID is our
#                   own, not FlashProve's published one (docs/COMMITMENT.md "If the fit does not
#                   match").
# A second call reuses a fit that differs; SEKISHO_REFIT=1 runs run.sh fit again (a new fit.N).
# Exit status: 0 done; 1 stopped; 4 KL.bin differs and SEKISHO_FIT_DIFFERS=stop.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
need_not_root
use_toolchain
state_load
mkdir -p "$LOGS"
policy=${SEKISHO_FIT_DIFFERS:-stop}
case $policy in
own | stop) ;;
*) die "SEKISHO_FIT_DIFFERS=$policy: use own or stop" ;;
esac
OWN=$ROOT/own
SEED_REL=examples/maverick/public-seed.bin
FITS_LINE='cp_commit: the worst-case check: every bounded site fits: at none of the sites that the check bounds can a prompt drive the value out of its range'

run_sh needs || die "run.sh needs: this machine lacks something (see $LOGS/run.sh-needs.log). Checkpoint C1 in scripts/gpu/README.md"

if [ "${WEIGHTS_CHECKED:-}" != yes ]; then
  run_sh checksums || die "run.sh checksums failed"
  state_set WEIGHTS_CHECKED yes
fi

# ---- helpers for the own-fit route ----

# The programs run as run.sh runs them: from the checkout's top, with only PATH and
# CUDA_VISIBLE_DEVICES kept (run.sh lines 55-63), HOME and TMPDIR below a plain work directory,
# umask 077.
fp_env() { # COMMAND...
  local keep=(PATH="$PATH" HOME="$OWN/home" TMPDIR="$OWN/tmp")
  if [ -n "${CUDA_VISIBLE_DEVICES+set}" ]; then keep+=(CUDA_VISIBLE_DEVICES="$CUDA_VISIBLE_DEVICES"); fi
  (cd "$FP" && umask 077 && env -i "${keep[@]}" "$@")
}

# Did run.sh fit stop only because KL.bin differs? Then fit.N holds all three configuration files,
# wsums.txt has the published digest, and the log's last stop names config/KL.bin alone.
fit_differs() { # FIT
  local d=$M/$1
  [ -n "$1" ] && [ -f "$d/config/KL.bin" ] && [ -f "$d/config/policy.txt" ] && [ -f "$d/config/layout.txt" ] &&
    [ "$(sha256_of "$d/config/KL.bin")" != "$PINNED_KL_SHA256" ] &&
    [ "$(sha256_of "$d/model/wsums.txt")" = "$PUBLISHED_WSUMS_SHA256" ] &&
    grep 'stopped in stage fit' "$LOGS/run.sh-fit.log" | tail -1 | grep -q 'not equal: config/KL.bin\.'
}

# Writes what C3 found to logs/fit-differs.txt, with copies of the fit's public files.
record_fit_differs() { # FIT
  local d=$M/$1
  mkdir -p "$LOGS/fit-differs"
  cp "$d/config/policy.txt" "$d/config/KL.bin" "$d/config/layout.txt" "$d/model/wsums.txt" "$d/model/fold.txt" "$LOGS/fit-differs/"
  {
    echo "checkpoint C3: KL.bin differs from examples/maverick/expected.txt"
    echo "date_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "fit: $d"
    echo "gpu: $(nvidia-smi --query-gpu=name,driver_version --format=csv,noheader -i "$(session_gpu)" 2>/dev/null || echo unknown)"
    echo "policy: SEKISHO_FIT_DIFFERS=$policy"
    echo "KL.bin sha256 published: $PINNED_KL_SHA256"
    echo "KL.bin sha256 ours:      $(sha256_of "$d/config/KL.bin")"
    echo "wsums.txt sha256:        $(sha256_of "$d/model/wsums.txt") (published: $PUBLISHED_WSUMS_SHA256)"
    echo "policy.txt sha256:       $(sha256_of "$d/config/policy.txt")"
    echo "layout.txt sha256:       $(sha256_of "$d/config/layout.txt")"
  } | tee "$LOGS/fit-differs.txt"
  state_set FIT_DIFFERS yes
  state_set FIT_DIFFERS_DIR "$d"
}

# cp_verify's planning call on the fit's files, as run.sh plan() makes it: exit 4 and only the line
# "PLAN ONLY: no proof was checked" (lines 1195-1205; the sed drops the lines that cover policy.txt).
own_plan() { # CONFIG_DIR
  local out status
  set +e
  out=$(fp_env bin/cp_verify -plan accounting "$1" 128 2>&1 |
    sed -n '/^h_par=/d; /^configuration=/d; /^plan: not the standard parameter form/p; $p')
  status=${PIPESTATUS[0]}
  set -e
  printf '%s\n' "exit status $status" "$out" | tee "$LOGS/own-plan.log"
  [ "$status" = 4 ] && [ "$out" = 'PLAN ONLY: no proof was checked' ] ||
    die "cp_verify -plan rejects the fit's files in $1 (see $LOGS/own-plan.log)"
}

# cp_commit and cp_prove read wsums.txt and fold.txt next to the weights; run.sh fit put them there
# before it stopped (beside_weights create, lines 1165-1190). They must equal the fit's copies.
own_beside_weights() { # FIT_DIR
  local name
  for name in wsums.txt fold.txt; do
    if [ ! -f "$F/$name" ] || [ -L "$F/$name" ] || [ "$(stat -c %h "$F/$name")" != 1 ] || ! cmp -s "$1/model/$name" "$F/$name"; then
      die "$F/$name is missing, a link, has a second hard link, or differs from $1/model/$name"
    fi
  done
}

own_commit() { # FIT
  local fitdir cfg n C id status
  fitdir=$(readlink -f "$M/$1") cfg=$(readlink -f "$M/$1/config")
  own_plan "$cfg"
  own_beside_weights "$fitdir"
  mkdir -p "$OWN" "$OWN/home" "$OWN/tmp"
  chmod 700 "$OWN" "$OWN/home" "$OWN/tmp"
  n=1
  while [ -e "$OWN/commitment.$n" ]; do n=$((n + 1)); done
  C=$OWN/commitment.$n
  mkdir -m 700 "$C"
  need_gpu_idle
  need_memory_gb "$COMMIT_MEMORY_GB" cp_commit
  local start
  start=$(date +%s)
  printf '%s\n' "cd $FP && prover/build/hc/cp_commit -weights $(readlink -f "$F") -config $cfg -M 1 -ivk $C/ivk -isk $C/isk -public-weights $SEED_REL" >"$C/command.txt"
  say "own fit: cp_commit, 39 to 43 minutes (examples/maverick/figures.txt)"
  set +e
  fp_env prover/build/hc/cp_commit -weights "$(readlink -f "$F")" -config "$cfg" -M 1 \
    -ivk "$C/ivk" -isk "$C/isk" -public-weights "$SEED_REL" 2>&1 | tee "$C/cp_commit.log"
  status=${PIPESTATUS[0]}
  set -e
  [ "$status" = 0 ] && [ "$(grep -cxF "$FITS_LINE" "$C/cp_commit.log")" = 1 ] ||
    die "cp_commit failed on our own fit (exit $status; see $C/cp_commit.log)"
  grep -q 'hides nothing' "$C/cp_commit.log" || die "cp_commit.log lacks 'hides nothing': was -public-weights in effect?"
  [ -f "$C/ivk/leaf/0.bin" ] || die "no $C/ivk/leaf/0.bin after cp_commit"
  id=$(sed -n 's/^commitment ID: //p' "$C/cp_commit.log" | tail -1)
  [[ $id =~ ^[0-9a-f]{64}$ ]] || die "no commitment ID in $C/cp_commit.log"
  state_set COMMIT_SECONDS "$(($(date +%s) - start))"
  {
    echo "commitment_source: own"
    echo "note: own fit, not FlashProve's published ID. KL.bin differs from examples/maverick/expected.txt (checkpoint C3); SEKISHO_FIT_DIFFERS=own"
    echo "commitment_id: $id"
    echo "published_commitment_id: $PUBLISHED_COMMITMENT_ID (not ours)"
    echo "fit: $fitdir"
    echo "commitment: $C"
    echo "command: $(cat "$C/command.txt")"
    echo "gpu: $(nvidia-smi --query-gpu=name,driver_version --format=csv,noheader -i "$(session_gpu)" 2>/dev/null || echo unknown)"
    echo "sha256 config/KL.bin: $(sha256_of "$cfg/KL.bin") (published: $PINNED_KL_SHA256)"
    echo "sha256 config/policy.txt: $(sha256_of "$cfg/policy.txt")"
    echo "sha256 config/layout.txt: $(sha256_of "$cfg/layout.txt")"
    echo "sha256 model/wsums.txt: $(sha256_of "$fitdir/model/wsums.txt") (published: $PUBLISHED_WSUMS_SHA256)"
    echo "sha256 model/fold.txt: $(sha256_of "$fitdir/model/fold.txt")"
    echo "sha256 ivk/key.bin: $(sha256_of "$C/ivk/key.bin") (published, for the published fit: $PUBLISHED_KEY_SHA256)"
    echo "sha256 ivk/leaf/0.bin: $(sha256_of "$C/ivk/leaf/0.bin") (published, for the published fit: $PUBLISHED_LEAF0_SHA256)"
  } | tee "$LOGS/commitment-source.txt"
  state_set OWN_KL_SHA256 "$(sha256_of "$cfg/KL.bin")"
  state_set FIT_DIR "$fitdir"
  state_set CONFIG_DIR "$cfg"
  state_set COMMITMENT_DIR "$C"
  state_set IVK_DIR "$C/ivk"
  state_set ISK_DIR "$C/isk"
  state_set COMMITMENT_ID "$id"
  state_set COMMITMENT_SOURCE own
  say "commitment ID $id: our own fit, NOT the published one ($PUBLISHED_COMMITMENT_ID)"
}

# Upstream's example request, proved and checked against our own ID: run.sh stage_prove() for a
# commitment it cannot see (lines 1623-1670). Copies the small files to logs/own-example/.
own_example() {
  local n P status verdict
  n=1
  while [ -e "$OWN/proof.$n" ]; do n=$((n + 1)); done
  P=$OWN/proof.$n
  mkdir -m 700 "$P" "$P/in"
  fp_env python3 -Bs prover/tools/make_request.py "$CONFIG_DIR/policy.txt" "$P/in/example.req" ||
    die "make_request.py failed"
  need_gpu_idle
  need_memory_gb "$PROVE_MEMORY_GB" cp_prove
  set +e
  fp_env prover/build/hc/cp_prove -isk "$ISK_DIR" -public-weights "$SEED_REL" -in "$P/in" -out "$P/out" \
    -in-step 1 -memory lean 2>&1 | tee "$P/cp_prove.log"
  status=${PIPESTATUS[0]}
  set -e
  [ "$status" = 0 ] && [ -f "$P/out/example.proof" ] && [ -f "$P/out/example.y" ] ||
    die "cp_prove failed on upstream's example under our own commitment: checkpoint C5 (see $P/cp_prove.log)"
  set +e
  fp_env bin/cp_verify "$CONFIG_DIR" "$IVK_DIR" "$P/in/example.req" "$P/out/example.y" "$P/out/example.proof" \
    -id "$COMMITMENT_ID" 2>&1 | sed '/^h_par=/d' >"$P/cp_verify.log"
  status=${PIPESTATUS[0]}
  set -e
  verdict=$(tail -n 1 "$P/cp_verify.log")
  mkdir -p "$LOGS/own-example"
  cp "$P/in/example.req" "$P/out/example.y" "$P/out/example.proof" "$P/cp_prove.log" "$P/cp_verify.log" "$LOGS/own-example/"
  [ "$status" = 0 ] && [ "$verdict" = YES ] ||
    die "cp_verify did not accept upstream's example under our own ID (exit $status, '$verdict'): checkpoint C5"
  echo "$P" >"$LOGS/own-example/proof-dir.txt"
  say "ok upstream's example proved and accepted under our own ID ($P)"
}

# ---- fit ----

fit=$(newest "$M" fit)
if [ "${COMMITMENT_SOURCE:-}" = own ] && [ -f "${COMMITMENT_DIR:-}/ivk/leaf/0.bin" ]; then
  say "a complete commitment to our own fit exists: $COMMITMENT_DIR (ID $COMMITMENT_ID, not the published one)"
  if [ "${SEKISHO_UPSTREAM_PROVE:-1}" = 1 ] && ! grep -qx YES <(tail -n 1 "$LOGS/own-example/cp_verify.log" 2>/dev/null); then
    own_example
  fi
  say "done (own fit). Next: 40_score.sh"
  exit 0
fi
if [ -n "$fit" ] && [ -f "$M/$fit/plan-passed.txt" ]; then
  say "a finished fit exists: $fit"
elif [ "${SEKISHO_REFIT:-0}" != 1 ] && fit_differs "$fit"; then
  say "an earlier fit differs from expected.txt: $fit; SEKISHO_FIT_DIFFERS=$policy (SEKISHO_REFIT=1 fits again)"
else
  start=$(date +%s)
  if ! run_sh fit; then
    fit=$(newest "$M" fit)
    fit_differs "$fit" || die "run.sh fit stopped (see $LOGS/run.sh-fit.log), and not only because KL.bin differs"
  fi
  state_set FIT_SECONDS "$(($(date +%s) - start))"
  fit=$(newest "$M" fit)
fi

if [ ! -f "$M/$fit/plan-passed.txt" ]; then
  # Checkpoint C3: KL.bin differs from expected.txt.
  record_fit_differs "$fit"
  if [ "$policy" = stop ]; then
    printf '%s STOP: %s\n' "[$(date -u +%H:%M:%S)]" "checkpoint C3: KL.bin differs from expected.txt and SEKISHO_FIT_DIFFERS=stop. The fit's files are in $LOGS/fit-differs/. Ask the owner (scripts/gpu/README.md, C3)" >&2
    exit 4
  fi
  check_sha256 "$M/$fit/model/wsums.txt" "$PUBLISHED_WSUMS_SHA256"
  own_commit "$fit"
  if [ "${SEKISHO_UPSTREAM_PROVE:-1}" = 1 ]; then own_example; fi
  say "done (own fit). Next: 40_score.sh"
  exit 0
fi

# ---- the published route ----

check_sha256 "$M/$fit/config/KL.bin" "$PINNED_KL_SHA256"
check_sha256 "$M/$fit/model/wsums.txt" "$PUBLISHED_WSUMS_SHA256"

commitment=$(newest "$M" commitment)
if [ -n "$commitment" ] && grep -q '^cp_commit: done\.' "$M/$commitment/cp_commit.log" 2>/dev/null; then
  say "a complete commitment exists: $commitment"
else
  need_gpu_idle
  need_memory_gb "$COMMIT_MEMORY_GB" cp_commit
  start=$(date +%s)
  run_sh commit || die "run.sh commit failed (see $LOGS/run.sh-commit.log and $M/<commitment.N>/cp_commit.log)"
  state_set COMMIT_SECONDS "$(($(date +%s) - start))"
  commitment=$(newest "$M" commitment)
fi

run_sh compare || die "run.sh compare: this is not the published commitment. Checkpoint C4 in scripts/gpu/README.md"
grep -q 'Your commitment is the published one\.' "$LOGS/run.sh-compare.log" || die "compare did not say 'Your commitment is the published one.'"

id=$(sed -n 's/^commitment ID: //p' "$M/$commitment/cp_commit.log" | tail -1)
[ "$id" = "$PUBLISHED_COMMITMENT_ID" ] || die "commitment ID $id is not the published $PUBLISHED_COMMITMENT_ID"
grep -q 'hides nothing' "$M/$commitment/cp_commit.log" || die "cp_commit.log lacks 'hides nothing': was -public-weights in effect?"
check_sha256 "$M/$commitment/ivk/key.bin" "$PUBLISHED_KEY_SHA256"
check_sha256 "$M/$commitment/ivk/leaf/0.bin" "$PUBLISHED_LEAF0_SHA256"

state_set FIT_DIR "$M/$fit"
state_set CONFIG_DIR "$M/$fit/config"
state_set COMMITMENT_DIR "$M/$commitment"
state_set IVK_DIR "$M/$commitment/ivk"
state_set ISK_DIR "$M/$commitment/isk"
state_set COMMITMENT_ID "$id"
state_set COMMITMENT_SOURCE published
printf '%s\n' "commitment_source: published" "commitment_id: $id" \
  "note: equal to examples/maverick/expected.txt (run.sh compare: 'Your commitment is the published one.')" \
  >"$LOGS/commitment-source.txt"
say "commitment ID $id: the published one (examples/maverick/expected.txt)"

if [ "${SEKISHO_UPSTREAM_PROVE:-1}" = 1 ]; then
  proof=$(newest "$M" proof)
  if [ -n "$proof" ] && [ -f "$M/$proof/out/example.proof" ] && grep -q '^YES$' "$M/$proof/cp_verify.log" 2>/dev/null; then
    say "upstream example already proved and checked: $proof"
  else
    need_gpu_idle
    need_memory_gb "$PROVE_MEMORY_GB" cp_prove
    run_sh prove || die "run.sh prove failed on upstream's example: checkpoint C5 in scripts/gpu/README.md"
  fi
fi
say "done. Next: 40_score.sh"
