#!/usr/bin/env bash
# The M3 GPU session as one Hugging Face Job: the driver that runs inside the container
# (scripts/gpu/README.md, "Run as a Hugging Face Job"). launch.sh starts it as
#   bash /job/scripts/gpu/hf/job.sh
# with the staging directory from stage.sh mounted read-only at /job and the owner's private bucket
# mounted read-write at /out. It starts as root, sets up, then runs every step as an ordinary user:
#   check-stage  the staged files against their MANIFEST, exactly (no file more, none less); a
#                root-owned copy in /opt/sekisho
#   root-setup   the work directory on the largest local file system, 01_root_setup.sh (packages,
#                gcc 13, user sekisho), the request set (checked with reqtool.py), and one GPU
#                pinned for the whole session (the first idle one)
#   provision    00_provision_check.sh                                   checkpoint C1
#   fetch        10_fetch_inputs.sh without the weights (FlashProve, calibration inputs)
#   download     10_fetch_inputs.sh: 232.1 GB of weights and run.sh checksums, up to 3 attempts
#                (a checksum mismatch is never retried), while
#   build        20_build.sh runs                                         checkpoint C2
#   fit-commit   30_fit_and_commit.sh                                     C3, C4, C5
#   score        40_score.sh, then
#   pass-mark    hf/pass_mark.sh: M1 check 5 at SEKISHO_MIN_CLASS_ACCURACY C6
#   prove        50_prove.sh
#   verify       60_verify_and_negative.sh                                C7
#   collect      70_collect.sh --destroy-isk; the tar goes to the bucket
# After every step, and every 5 minutes from a background loop, it copies the progress log, each
# step's log, the scripts' logs/, state.env and the public outputs made so far (public/: the
# commitment ID, the configuration files, ivk/, proofs and token files, verify.tsv) to
# /out/run-<UTC time>/, so a timeout or a failure still leaves the record.
# The deadline: the job's timeout (HF_JOB_TIMEOUT, else SEKISHO_HF_TIMEOUT_SECONDS from launch.sh)
# minus SEKISHO_DEADLINE_RESERVE_MIN minutes, counted from this script's start. At the deadline it
# stops the running step and collects what exists, before Hugging Face kills the container.
# It never copies isk/, and deletes it at the end, also after a failure.
# Environment (launch.sh sets it with -e):
#   SEKISHO_FIT_DIFFERS         own or stop: what 30_fit_and_commit.sh does if KL.bin differs. Required
#   SEKISHO_MIN_CLASS_ACCURACY  the pass mark per clear class, 0.8 to 1 (default 0.9)
#   SEKISHO_HF_FLAVOR           recorded in the host label (default h200x2)
#   SEKISHO_HF_TIMEOUT_SECONDS  the job's --timeout in seconds, if HF_JOB_TIMEOUT is not set
#   SEKISHO_DEADLINE_RESERVE_MIN  minutes kept for stopping and collecting (default 20)
#   SEKISHO_JOB_DIR, SEKISHO_OUT  the two mount points (default /job and /out)
# Exit status: 0 every step passed; 4 KL.bin differs and SEKISHO_FIT_DIFFERS=stop; 2 a wrong setting
# or no writable bucket; 124 the deadline came first; otherwise the failed step's own status.
set -uo pipefail

JOB=${SEKISHO_JOB_DIR:-/job}
OUT=${SEKISHO_OUT:-/out}
CODE=/opt/sekisho
SESSION_USER=sekisho
POLICY=${SEKISHO_FIT_DIFFERS:-}
MARK=${SEKISHO_MIN_CLASS_ACCURACY:-0.9}
FLAVOR=${SEKISHO_HF_FLAVOR:-h200x2}
RESERVE_MIN=${SEKISHO_DEADLINE_RESERVE_MIN:-20}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
JOB_T0=$(date +%s)
RUN=$OUT/run-$STAMP
TMPJOB=/var/tmp/sekisho-job
LOCAL=$TMPJOB/run-$STAMP
ROOT_FILE=$TMPJOB/root-$STAMP.txt # the work directory, for the background loop (set after its fork)
DEADLINE_FILE=$LOCAL/deadline.txt
PROGRESS=$LOCAL/progress.log
STEPS_TSV=$LOCAL/steps.tsv
ROOT='' GPU='' REACHED=start FINAL=running EXIT_CODE=0 HEARTBEAT='' DEADLINE=''
export SEKISHO_FIT_DIFFERS=$POLICY SEKISHO_MIN_CLASS_ACCURACY=$MARK SEKISHO_STAGE_INFO=$CODE/STAGE-INFO

mkdir -p "$LOCAL/steps"
printf 'step\texit\tstarted_utc\tseconds\n' >"$STEPS_TSV"

progress() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$PROGRESS"
}

# ---- settings and the bucket, before anything costs time ----
case $POLICY in
own | stop) ;;
*)
  echo "SEKISHO_FIT_DIFFERS must be own or stop (got '$POLICY')" >&2
  exit 2
  ;;
esac
if ! awk -v x="$MARK" 'BEGIN { exit !(x ~ /^(0\.[0-9]+|1|1\.0+)$/ && x + 0 >= 0.8 && x + 0 <= 1) }'; then
  echo "SEKISHO_MIN_CLASS_ACCURACY must be a number from 0.8 to 1 (got '$MARK')" >&2
  exit 2
fi
[[ $RESERVE_MIN =~ ^[0-9]{1,3}$ ]] || {
  echo "SEKISHO_DEADLINE_RESERVE_MIN must be a whole number of minutes (got '$RESERVE_MIN')" >&2
  exit 2
}
if ! mkdir -p "$RUN" || ! echo "run-$STAMP" >"$RUN/started.txt"; then
  echo "cannot write to $RUN: is the bucket mounted read-write at $OUT?" >&2
  exit 2
fi
echo "run-$STAMP" >"$OUT/latest-run.txt" 2>/dev/null || true

# The deadline, in seconds since the epoch. HF_JOB_TIMEOUT counts from the start of the attempt,
# image pull and volume mounts included (huggingface_hub docs, "Built-in Environment Variables");
# this script starts after those, so the reserve also covers them.
timeout_s=${HF_JOB_TIMEOUT:-${SEKISHO_HF_TIMEOUT_SECONDS:-}}
timeout_s=${timeout_s%%.*}
if [[ $timeout_s =~ ^[0-9]+$ ]] && [ "$timeout_s" -gt $((RESERVE_MIN * 60)) ]; then
  DEADLINE=$((JOB_T0 + timeout_s - RESERVE_MIN * 60))
fi

# ---- the record: summary.json and copies to the bucket ----

write_summary() { # STATUS
  if command -v python3 >/dev/null 2>&1 && [ -f "$CODE/scripts/gpu/hf/summary.py" ]; then
    SEKISHO_GPU_ROOT=${ROOT:-/nonexistent} SEKISHO_GPU=$GPU \
      python3 -I "$CODE/scripts/gpu/hf/summary.py" "$LOCAL" "$1" "$REACHED" 2>>"$LOCAL/summary-errors.log" && return
  fi
  # Before python3 is installed: the bare facts.
  printf '{\n  "status": "%s",\n  "step_reached": "%s",\n  "note": "python3 not available yet; see steps.tsv and progress.log"\n}\n' \
    "$1" "$REACHED" >"$LOCAL/summary.json"
}

# One path from state.env, read as text, never sourced (this runs as root and the session user
# writes the file). Prints it only if it is a plain path below the work directory.
state_path() { # ROOT KEY
  local v
  v=$(sed -n "s/^$2=//p" "$1/state.env" 2>/dev/null | tail -1)
  if [[ $v =~ ^/[A-Za-z0-9/._-]+$ ]] && [[ $v == "$1/"* ]] && [[ $v != *..* ]]; then echo "$v"; fi
}

# The public outputs, as soon as they exist: the commitment ID, the three configuration files,
# ivk/, every proof and token file, verify.tsv. Each is read from a state.env entry that its script
# writes only once the file is complete. Files that never change are copied once. Never isk/.
push_public() { # ROOT
  local work=$1 pub=$RUN/public id cfg ivk prove verify f
  [ -f "$work/state.env" ] || return 0
  id=$(sed -n 's/^COMMITMENT_ID=//p' "$work/state.env" | tail -1)
  [[ $id =~ ^[0-9a-f]{64}$ ]] || return 0
  mkdir -p "$pub"
  echo "$id" >"$pub/commitment-id.txt"
  sed -n 's/^COMMITMENT_SOURCE=//p' "$work/state.env" | tail -1 >"$pub/commitment-source.txt"
  cfg=$(state_path "$work" CONFIG_DIR)
  if [ -n "$cfg" ] && [ ! -f "$pub/config/.complete" ]; then
    mkdir -p "$pub/config"
    cp -f "$cfg/policy.txt" "$cfg/KL.bin" "$cfg/layout.txt" "$pub/config/" && touch "$pub/config/.complete"
  fi
  ivk=$(state_path "$work" IVK_DIR)
  if [ -n "$ivk" ] && [ "$(basename "$ivk")" = ivk ] && [ ! -f "$pub/ivk/.complete" ] &&
    [ -z "$(find "$ivk" -type l 2>/dev/null)" ]; then
    mkdir -p "$pub/ivk"
    cp -rf "$ivk/." "$pub/ivk/" && touch "$pub/ivk/.complete"
  fi
  prove=$(state_path "$work" PROVE_DIR)
  if [ -n "$prove" ]; then
    mkdir -p "$pub/proofs"
    while IFS= read -r f; do
      [ -f "$pub/proofs/$(basename "$f")" ] || cp -f "$f" "$pub/proofs/"
    done < <(find "$prove" -path '*/out/*' \( -name '*.proof' -o -name '*.y' \) -type f 2>/dev/null)
  fi
  verify=$(state_path "$work" VERIFY_DIR)
  if [ -n "$verify" ] && [ -f "$verify/verify.tsv" ]; then cp -f "$verify/verify.tsv" "$pub/verify.tsv"; fi
}

# Copies the local record, the scripts' logs/, state.env and the public outputs to the bucket.
# The work directory comes from ROOT_FILE, not from ROOT: the background loop forks before
# root-setup sets ROOT. Never isk/: nothing below copies from a commitment directory but ivk/.
push() {
  (
    flock 7
    local work=''
    work=$(cat "$ROOT_FILE" 2>/dev/null)
    mkdir -p "$RUN"
    cp -rf "$LOCAL/." "$RUN/" 2>>"$LOCAL/push-errors.log"
    if [ -n "$work" ] && [ -d "$work/logs" ]; then
      mkdir -p "$RUN/gpu-logs"
      cp -rf "$work/logs/." "$RUN/gpu-logs/" 2>>"$LOCAL/push-errors.log"
    fi
    if [ -n "$work" ] && [ -f "$work/state.env" ]; then cp -f "$work/state.env" "$RUN/state.env" 2>>"$LOCAL/push-errors.log"; fi
    if [ -n "$work" ]; then push_public "$work" 2>>"$LOCAL/push-errors.log"; fi
    true
  ) 7>>"$TMPJOB/push.lock"
}

# Every minute: the deadline; every 5 minutes: a progress line and a copy to the bucket. At the
# deadline it tells the main shell (SIGUSR1) and ends.
heartbeat() {
  local main=$1 n=0
  while sleep 60; do
    n=$((n + 1))
    if [ -n "$DEADLINE" ] && [ "$(date +%s)" -ge "$DEADLINE" ]; then
      date -u +%Y-%m-%dT%H:%M:%SZ >"$DEADLINE_FILE"
      kill -USR1 "$main" 2>/dev/null
      return 0
    fi
    if [ $((n % 5)) = 0 ]; then
      progress "still running: step $(cat "$LOCAL/current-step.txt" 2>/dev/null || echo '?')" >/dev/null
      push
    fi
  done
}

destroy_isk() {
  [ -n "$ROOT" ] && [ -d "$ROOT" ] || return 0
  local d
  while IFS= read -r d; do
    rm -rf -- "$d" && progress "deleted $d"
  done < <(find "$ROOT/work" "$ROOT/own" -maxdepth 2 -type d -name isk -path '*/commitment.*/isk' 2>/dev/null)
}

# Stops every process of the session user: SIGTERM, up to 60 s to exit, then SIGKILL. `kill -1`
# as that user reaches all of its processes but the caller (bash builtin; no procps needed). What
# is left is counted from /proc: `kill -0 -1` also reaches runuser's own parent, so it never fails.
# shellcheck disable=SC2329  # called by stop_user_processes
user_processes() {
  local uid
  uid=$(id -u "$SESSION_USER" 2>/dev/null) || {
    echo 0
    return
  }
  grep -l "^Uid:[[:space:]]*${uid}[[:space:]]" /proc/[0-9]*/status 2>/dev/null | wc -l
}
# shellcheck disable=SC2329  # called by on_deadline, a trap
stop_user_processes() {
  id "$SESSION_USER" >/dev/null 2>&1 || return 0
  runuser -u "$SESSION_USER" -- bash -c 'kill -TERM -1' 2>/dev/null
  local _
  for _ in $(seq 1 60); do
    [ "$(user_processes)" -gt 0 ] || return 0
    sleep 1
  done
  progress "processes of $SESSION_USER still running after 60 s: SIGKILL"
  runuser -u "$SESSION_USER" -- bash -c 'kill -KILL -1' 2>/dev/null
  sleep 2
}

# ---- running a step ----

# The ordinary user's environment: nothing of root's but what the scripts need.
as_user() { # COMMAND...
  local home
  home=$(getent passwd "$SESSION_USER" | cut -d: -f6)
  runuser -u "$SESSION_USER" -- env -i HOME="$home" USER="$SESSION_USER" LOGNAME="$SESSION_USER" \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 TERM=dumb \
    SEKISHO_GPU_ROOT="$ROOT" CUDA_VISIBLE_DEVICES="$GPU" \
    SEKISHO_HOST_LABEL="Hugging Face Jobs, flavor $FLAVOR, host $(hostname), GPU $GPU" \
    SEKISHO_STAGE_INFO="$CODE/STAGE-INFO" \
    SEKISHO_FIT_DIFFERS="$POLICY" SEKISHO_UPSTREAM_PROVE=1 "$@"
}

run_step() { # NAME root|user COMMAND...: output to the job's log and steps/NAME.log
  local name=$1 who=$2 log started t0 status
  shift 2
  log=$LOCAL/steps/$name.log
  started=$(date -u +%Y-%m-%dT%H:%M:%SZ) t0=$(date +%s)
  echo "$name" >"$LOCAL/current-step.txt"
  progress "step $name: start"
  # In the background, then wait: bash runs a trap only between commands, and `wait` is the one
  # command that a signal interrupts. With pipefail the pipeline's status is the step's, unless
  # tee itself fails.
  if [ "$who" = root ]; then
    "$@" 2>&1 | tee -a "$log" &
  else
    as_user "$@" 2>&1 | tee -a "$log" &
  fi
  wait $!
  status=$?
  printf '%s\t%s\t%s\t%s\n' "$name" "$status" "$started" "$(($(date +%s) - t0))" >>"$STEPS_TSV"
  progress "step $name: exit $status after $(($(date +%s) - t0)) s"
  write_summary running
  push
  return "$status"
}

finish() { # STATUS EXIT_CODE
  FINAL=$1 EXIT_CODE=$2
  trap - TERM INT USR1
  if [ -n "$ROOT" ] && { [ "$FINAL" = failed ] || [ "$FINAL" = deadline ]; } &&
    grep -q '^COMMITMENT_ID=' "$ROOT/state.env" 2>/dev/null && [ ! -f "$LOCAL/collected.txt" ]; then
    # The runbook: collect even after a failed checkpoint; the logs are the record.
    REACHED_BEFORE=$REACHED
    run_step collect-after-failure user bash "$CODE/scripts/gpu/70_collect.sh" --destroy-isk && copy_collected
    REACHED=$REACHED_BEFORE
  fi
  destroy_isk
  progress "finished: $FINAL (step reached: $REACHED, exit $EXIT_CODE)"
  write_summary "$FINAL"
  push
  if [ -n "$HEARTBEAT" ]; then kill "$HEARTBEAT" 2>/dev/null; fi
  exit "$EXIT_CODE"
}

# shellcheck disable=SC2329  # called by the trap below
on_signal() {
  progress "received a stop signal (job timeout or hf jobs cancel) during step $REACHED"
  finish killed 143
}
# shellcheck disable=SC2329  # called by the trap below
on_deadline() {
  trap - USR1
  progress "DEADLINE: $RESERVE_MIN minutes before the job's timeout, during step $REACHED. Stopping the step, then collecting what exists"
  stop_user_processes
  finish deadline 124
}
trap on_signal TERM INT
trap on_deadline USR1
trap destroy_isk EXIT

stop_at() { # STEP EXIT_CODE MESSAGE
  REACHED=$1
  progress "STOP at $1: $3"
  finish failed "$2"
}

copy_collected() {
  local t
  for t in "$ROOT"/collect/sekisho-gpu-*.tar "$ROOT"/collect/sekisho-gpu-*.tar.sha256; do
    [ -f "$t" ] || continue
    cp -f "$t" "$RUN/" && progress "copied $(basename "$t") to the bucket"
  done
  date -u +%Y-%m-%dT%H:%M:%SZ >"$LOCAL/collected.txt"
}

progress "Sekisho M3 GPU session as a Hugging Face Job: run-$STAMP, flavor $FLAVOR, SEKISHO_FIT_DIFFERS=$POLICY, pass mark $MARK"
progress "results: $RUN (bucket mounted at $OUT)"
if [ -n "$DEADLINE" ]; then
  progress "timeout ${timeout_s} s (HF_JOB_TIMEOUT=${HF_JOB_TIMEOUT:-unset}); deadline $(date -u -d "@$DEADLINE" +%Y-%m-%dT%H:%M:%SZ), $RESERVE_MIN min before it"
else
  progress "WARNING: no usable timeout (HF_JOB_TIMEOUT=${HF_JOB_TIMEOUT:-unset}, SEKISHO_HF_TIMEOUT_SECONDS=${SEKISHO_HF_TIMEOUT_SECONDS:-unset}): no deadline collect"
fi
write_summary running
push
heartbeat "$$" &
HEARTBEAT=$!

# ---- check-stage: the staged files, as staged ----
# The local staging directory reaches the job through a folder of <namespace>/jobs-artifacts that
# is never cleaned (huggingface_hub HfApi.sync_job_volume syncs without delete). So a file left by
# an earlier stage at the same path would still be here: the set of files must equal MANIFEST's.
# shellcheck disable=SC2329  # called through run_step
check_stage() {
  [ -f "$JOB/MANIFEST" ] || {
    echo "no $JOB/MANIFEST: stage with scripts/gpu/hf/stage.sh"
    return 1
  }
  (cd "$JOB" && sha256sum --check --strict --quiet MANIFEST) || return 1
  local extra
  extra=$(LC_ALL=C comm -3 \
    <(sed -E 's/^[0-9a-f]{64} [ *]//' "$JOB/MANIFEST" | LC_ALL=C sort) \
    <(cd "$JOB" && find . -type f ! -path ./MANIFEST -print | sed 's|^\./||' | LC_ALL=C sort))
  if [ -n "$extra" ]; then
    echo "the staged files differ from MANIFEST (left: listed but missing; right: present but not listed):"
    echo "$extra"
    echo "an earlier stage at the same local path left files in the jobs-artifacts bucket: stage into a new directory"
    return 1
  fi
  rm -rf "$CODE"
  mkdir -p "$CODE"
  cp -r "$JOB/." "$CODE/"
  chown -R root:root "$CODE"
  chmod -R u+rwX,go+rX,go-w "$CODE"
  (cd "$CODE" && sha256sum --check --strict --quiet MANIFEST) || return 1
  echo "staged files match MANIFEST exactly ($(wc -l <"$CODE/MANIFEST") files)"
  cat "$CODE/STAGE-INFO"
}
REACHED=check-stage
run_step check-stage root check_stage || stop_at check-stage 1 "the staged files do not match their MANIFEST"

# ---- root-setup ----
# The work directory goes on the local file system with the most free space, among every mount
# (the HF Jobs docs do not say where the flavor's disk is mounted). Its path may hold only
# A-Z a-z 0-9 / . _ - (run.sh lines 386-391), and no directory above it may be writable by others
# without the sticky bit (run.sh open_above()). Below 300 GB free it stops at once: that is
# 00_provision_check.sh's FAIL line (232.1 GB of weights, 10 GB commit, the environments).
MIN_ROOT_GB=${SEKISHO_MIN_ROOT_GB:-300} # as SEKISHO_MIN_DISK_GB in 00_provision_check.sh; for tests
pick_root() {
  local best='' best_free=0 avail fstype target
  echo "HF_JOB_DISK_GB=${HF_JOB_DISK_GB:-unset} (the flavor's disk, per Hugging Face)" >&2
  while read -r avail fstype target; do
    [[ $avail =~ ^[0-9]+$ ]] || continue
    case $target in
    "$JOB" | "$JOB"/* | "$OUT" | "$OUT"/* | /proc | /proc/* | /sys | /sys/* | /dev | /dev/* | /run | /run/* | /boot | /boot/*) continue ;;
    esac
    case $fstype in
    tmpfs | devtmpfs | proc | sysfs | squashfs | nsfs | cgroup* | fuse* | nfs* | cifs | smb* | 9p | ramfs) continue ;;
    esac
    [ -d "$target" ] || continue
    echo "candidate: $target ($fstype): $((avail / 1000000000)) GB free" >&2
    if [ "$avail" -gt "$best_free" ]; then best_free=$avail best=$target; fi
  done < <(df -B1 --output=avail,fstype,target 2>/dev/null | tail -n +2)
  [ -n "$best" ] || {
    echo "no local file system found (df)" >&2
    return 1
  }
  echo "chosen: $best, $((best_free / 1000000000)) GB free" >&2
  if [ $((best_free / 1000000000)) -lt "$MIN_ROOT_GB" ]; then
    echo "the largest local file system has $((best_free / 1000000000)) GB free; the session needs at least $MIN_ROOT_GB (00_provision_check.sh)" >&2
    return 1
  fi
  if [ "$(df -P /home 2>/dev/null | awk 'NR == 2 { print $6 }')" = "$best" ]; then
    echo "/home/$SESSION_USER/sekisho-gpu"
  else
    if (((8#$(stat -c %a "$best") & 8#1002) == 2)); then chmod o+t "$best"; fi
    mkdir -p "${best%/}/sekisho"
    chmod 755 "${best%/}/sekisho"
    echo "${best%/}/sekisho/gpu"
  fi
}

root_setup() {
  ROOT=$(pick_root) || return 1
  [[ $ROOT =~ ^/[A-Za-z0-9/._-]+$ ]] || {
    echo "work directory $ROOT: not a plain path"
    return 1
  }
  echo "work directory: $ROOT"
  echo "$ROOT" >"$ROOT_FILE"
  bash "$CODE/scripts/gpu/01_root_setup.sh" "$SESSION_USER" "$ROOT" || return 1
  rm -rf "$ROOT/requests"
  cp -r "$CODE/requests" "$ROOT/requests"
  chown -R "$SESSION_USER:$SESSION_USER" "$ROOT/requests"
  echo "requests: $(find "$ROOT/requests" -name '*.req' | wc -l) request files in $ROOT/requests"
  # The request set, now that python3 is installed: before hours of download, build and commit.
  python3 -I "$CODE/scripts/gpu/reqtool.py" check "$ROOT/requests" || return 1
  nvidia-smi || return 1
  nvidia-smi --query-gpu=index,uuid,name,compute_cap,memory.total,memory.used,driver_version --format=csv
}
REACHED=root-setup
# root_setup sets ROOT, so it runs in this shell: its output goes to the step log by redirection.
t0=$(date +%s) started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
echo root-setup >"$LOCAL/current-step.txt"
progress "step root-setup: start"
root_setup > >(tee "$LOCAL/steps/root-setup.log") 2>&1
status=$?
printf '%s\t%s\t%s\t%s\n' root-setup "$status" "$started" "$(($(date +%s) - t0))" >>"$STEPS_TSV"
progress "step root-setup: exit $status after $(($(date +%s) - t0)) s"
[ "$status" = 0 ] || stop_at root-setup "$status" "no large enough disk, 01_root_setup.sh, or the request set failed (see steps/root-setup.log)"
export SEKISHO_GPU_ROOT=$ROOT
# shellcheck source=SCRIPTDIR/../lib.sh
source "$CODE/scripts/gpu/lib.sh"
GPU=$(first_idle_gpu)
[ -n "$GPU" ] || stop_at root-setup 1 "no GPU of compute capability 9.0 with 80,000 MiB and under 2,048 MiB in use (C1)"
progress "pinned GPU $GPU (CUDA_VISIBLE_DEVICES) for the whole session; any other GPU stays idle"
write_summary running
push

S=$CODE/scripts/gpu

REACHED=provision
run_step provision user bash "$S/00_provision_check.sh" || stop_at provision $? "checkpoint C1: the machine fails a check (see steps/provision.log)"

REACHED=fetch
run_step fetch user env SEKISHO_SKIP_WEIGHTS=1 bash "$S/10_fetch_inputs.sh" || stop_at fetch $? "FlashProve or the calibration inputs could not be fetched or checked"

# The weights, up to 3 attempts. run.sh download gives up at once on any HTTP error (fetch(), run.sh
# lines 1287-1302), even a passing 503; a new call resumes partial files and never replaces a
# complete one. 10_fetch_inputs.sh exits 5 when run.sh checksums finds a wrong file (C2): that is
# never retried. Each attempt is its own line in steps.tsv.
download_weights() {
  local attempt status=1 name
  for attempt in 1 2 3; do
    if [ -f "$DEADLINE_FILE" ]; then break; fi
    name=download
    if [ "$attempt" -gt 1 ]; then name=download-attempt$attempt; fi
    run_step "$name" user bash "$S/10_fetch_inputs.sh" && return 0
    status=$?
    if [ "$status" = 5 ] || [ -f "$DEADLINE_FILE" ] || [ "$attempt" = 3 ]; then break; fi
    progress "download attempt $attempt failed (exit $status); attempt $((attempt + 1)) in $((attempt * 60)) s"
    sleep $((attempt * 60))
  done
  return "$status"
}

# The download and the build run at once, as in the runbook (steps 4 and 5).
REACHED=download+build
# Whichever fails first stops the job at once (wait -n, bash 5.1 or later; Ubuntu 24.04 has 5.2):
# the job's exit ends the container and the other step with it.
download_weights &
download_pid=$!
run_step build user bash "$S/20_build.sh" &
build_pid=$!
pending=("$download_pid" "$build_pid")
while [ "${#pending[@]}" -gt 0 ]; do
  done_pid=''
  wait -n -p done_pid "${pending[@]}"
  status=$?
  left=()
  for pid in "${pending[@]}"; do [ "$pid" = "$done_pid" ] || left+=("$pid"); done
  pending=("${left[@]}")
  if [ -z "$done_pid" ]; then
    stop_at download+build "$status" "wait -n returned no step (status $status)"
  elif [ "$done_pid" = "$download_pid" ]; then
    [ "$status" = 0 ] || stop_at download "$status" "checkpoint C2: the weights could not be fetched in 3 attempts, or a checksum differs (exit 5; see steps/download*.log)"
  else
    [ "$status" = 0 ] || stop_at build "$status" "the build failed (see steps/build.log and gpu-logs/)"
  fi
done

REACHED=fit-commit
run_step fit-commit user bash "$S/30_fit_and_commit.sh"
status=$?
if [ "$status" = 4 ]; then
  progress "checkpoint C3: KL.bin differs from expected.txt and SEKISHO_FIT_DIFFERS=stop. The fit's files are in gpu-logs/fit-differs/"
  finish stopped-fit-differs 4
fi
[ "$status" = 0 ] || stop_at fit-commit "$status" "checkpoint C3, C4 or C5 (see steps/fit-commit.log)"
if grep -q '^COMMITMENT_SOURCE=own' "$ROOT/state.env"; then
  progress "commitment: OUR OWN FIT, not FlashProve's published ID (gpu-logs/commitment-source.txt)"
fi

REACHED=score
score_before=$(state_path "$ROOT" SCORE_DIR)
run_step score user bash "$S/40_score.sh"
score_status=$?
progress "40_score.sh exit $score_status (default pass mark 0.9); now the pass mark $MARK decides"
REACHED=pass-mark
run_step pass-mark user bash "$S/hf/pass_mark.sh" "$MARK" "$score_before" ||
  stop_at pass-mark $? "checkpoint C6: M1 check 5 fails at pass mark $MARK, or scoring stopped (see steps/score.log)"

REACHED=prove
run_step prove user bash "$S/50_prove.sh" || stop_at prove $? "cp_prove failed, or a request got no proof (see steps/prove.log)"

REACHED=verify
run_step verify user bash "$S/60_verify_and_negative.sh" || stop_at verify $? "checkpoint C7: a proof was rejected, or an altered input accepted"

REACHED=collect
run_step collect user bash "$S/70_collect.sh" --destroy-isk || stop_at collect $? "70_collect.sh failed"
copy_collected
finish passed 0
