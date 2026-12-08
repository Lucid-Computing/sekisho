#!/usr/bin/env bash
# Launches the M3 GPU session as one Hugging Face Job (scripts/gpu/README.md, "Run as a Hugging Face
# Job"). Runs on your machine. Without --go it only stages and prints, and asks hf for a dry run,
# which submits nothing and uploads nothing (huggingface_hub 2.4.0 cli/jobs.py: with --dry-run the
# volumes are not synced and run_job is not called). Usage:
#   scripts/gpu/hf/launch.sh [--stage DIR] [--go]
#     --stage DIR  use a staging directory that stage.sh made (checked against its MANIFEST);
#                  default: stage now into a new directory named with the UTC time
#                  ($SEKISHO_HF_STAGE_PARENT, default $TMPDIR or /tmp)
#     --go         submit the job. Needs SEKISHO_ALLOW_HF_SPEND=yes and SEKISHO_FIT_DIFFERS set, and
#                  the bucket must exist and be private. This spends money: up to the timeout x
#                  the flavor's hourly price
# Settings, from the environment:
#   SEKISHO_FIT_DIFFERS         own or stop (no default: the owner decides; the dry run shows "stop")
#   SEKISHO_MIN_CLASS_ACCURACY  the M1 check 5 pass mark per clear class, 0.8 to 1 (default 0.9)
#   SEKISHO_HF_TIMEOUT          the job's hard time limit, and so the cost ceiling (default 12h)
#   SEKISHO_DEADLINE_RESERVE_MIN  minutes before the timeout at which the job stops and collects
#                               (default 20)
#   SEKISHO_HF_BUCKET           the private output bucket (default 0xchqrles/sekisho-m3)
#   SEKISHO_HF_FLAVOR           default h200x2 (2x H200 141 GB, 512 GB RAM, 46 vCPU, $10/h)
#   SEKISHO_HF_IMAGE            default nvidia/cuda 13.0.3 base on Ubuntu 24.04, pinned by digest
# One staging directory per launch. hf copies it into a folder of <namespace>/jobs-artifacts named
# from its local path and this machine's name, and never deletes files there (huggingface_hub
# 2.4.0 HfApi.sync_job_volume, _derive_job_volume_name; sync_bucket delete=False). A new path gives
# a new folder. After a submission, launch.sh writes DIR.launched next to DIR and refuses to submit
# DIR again; stage.sh refuses to stage into it again. job.sh also stops at once if the files differ
# from MANIFEST.
# No token goes on the command line or in a file: hf uses its own login (hf auth login).
set -euo pipefail

die() {
  echo "launch.sh: STOP: $*" >&2
  exit 1
}
here=$(cd "$(dirname "$0")" && pwd)
go=no stage=''
while [ $# -gt 0 ]; do
  case $1 in
  --go) go=yes ;;
  --stage)
    [ $# -ge 2 ] || die "--stage needs a directory"
    stage=$2
    shift
    ;;
  *) die "unknown argument $1 (usage: launch.sh [--stage DIR] [--go])" ;;
  esac
  shift
done

FLAVOR=${SEKISHO_HF_FLAVOR:-h200x2}
TIMEOUT=${SEKISHO_HF_TIMEOUT:-12h}
BUCKET=${SEKISHO_HF_BUCKET:-0xchqrles/sekisho-m3}
# nvidia/cuda:13.0.3-base-ubuntu24.04, index digest from Docker Hub's tag list, read 2026-12-04.
IMAGE=${SEKISHO_HF_IMAGE:-nvidia/cuda:13.0.3-base-ubuntu24.04@sha256:7c7413a56200486f71f181cad9310f6fd31b6bb21816ade15fc9c1e1e927a5c1}
POLICY=${SEKISHO_FIT_DIFFERS:-}
MARK=${SEKISHO_MIN_CLASS_ACCURACY:-0.9}
RESERVE=${SEKISHO_DEADLINE_RESERVE_MIN:-20}

# ---- settings ----
[[ $BUCKET =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "SEKISHO_HF_BUCKET=$BUCKET: give NAMESPACE/NAME"
[[ $TIMEOUT =~ ^([0-9]+)([smhd]?)$ ]] || die "SEKISHO_HF_TIMEOUT=$TIMEOUT: a whole number with s, m, h or d"
n=${BASH_REMATCH[1]} unit=${BASH_REMATCH[2]:-s}
case $unit in
s) seconds=$n ;;
m) seconds=$((n * 60)) ;;
h) seconds=$((n * 3600)) ;;
d) seconds=$((n * 86400)) ;;
esac
[ "$seconds" -ge 3600 ] || die "SEKISHO_HF_TIMEOUT=$TIMEOUT: under one hour cannot finish the session"
[[ $RESERVE =~ ^[0-9]{1,3}$ ]] && [ $((RESERVE * 60)) -lt "$seconds" ] ||
  die "SEKISHO_DEADLINE_RESERVE_MIN=$RESERVE: whole minutes, less than the timeout"
awk -v x="$MARK" 'BEGIN { exit !(x ~ /^(0\.[0-9]+|1|1\.0+)$/ && x + 0 >= 0.8 && x + 0 <= 1) }' ||
  die "SEKISHO_MIN_CLASS_ACCURACY=$MARK: a number from 0.8 to 1"
case $POLICY in
own | stop) ;;
'')
  [ "$go" = no ] || die "set SEKISHO_FIT_DIFFERS to own or stop: the owner decides what happens if KL.bin differs (scripts/gpu/README.md, C3)"
  POLICY=stop
  echo "note: SEKISHO_FIT_DIFFERS is not set; the dry run shows 'stop' as a placeholder"
  ;;
*) die "SEKISHO_FIT_DIFFERS=$POLICY: own or stop" ;;
esac
case $FLAVOR in
h200x2) price_cents=1000 ;; # hf jobs hardware, read 2026-12-04: h200x2 $10.00/hour
*) die "SEKISHO_HF_FLAVOR=$FLAVOR: only h200x2 is planned and priced here (scripts/gpu/README.md)" ;;
esac
ceiling_cents=$(((seconds * price_cents + 3599) / 3600))

# ---- stage ----
if [ -n "$stage" ]; then
  [ -f "$stage/MANIFEST" ] && [ -f "$stage/STAGE-INFO" ] || die "$stage is not a staging directory (no MANIFEST or STAGE-INFO)"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$stage" && sha256sum -c --quiet MANIFEST) || die "$stage does not match its MANIFEST: stage again"
  else
    (cd "$stage" && shasum -a 256 -c --quiet MANIFEST) || die "$stage does not match its MANIFEST: stage again"
  fi
else
  parent=${SEKISHO_HF_STAGE_PARENT:-${TMPDIR:-/tmp}}
  stage=$(mktemp -d "${parent%/}/sekisho-stage-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  bash "$here/stage.sh" "$stage"
fi
stage=$(cd "$stage" && pwd)
if [ -e "$stage.launched" ]; then
  die "$stage was already submitted ($stage.launched): its jobs-artifacts folder may hold old files. Stage into a new directory"
fi
# The job reads exactly what MANIFEST lists, plus MANIFEST.
listed=$(($(wc -l <"$stage/MANIFEST") + 1))
present=$(find "$stage" -type f | wc -l | tr -d ' ')
[ "$listed" = "$present" ] || die "$stage holds $present files but MANIFEST lists $((listed - 1)): stage again"

opts=(--flavor "$FLAVOR" --timeout "$TIMEOUT" --detach
  --name sekisho-m3 --label project=sekisho --label milestone=m3
  -v "$stage:/job:ro" -v "hf://buckets/$BUCKET:/out:rw"
  -e "SEKISHO_FIT_DIFFERS=$POLICY" -e "SEKISHO_MIN_CLASS_ACCURACY=$MARK" -e "SEKISHO_HF_FLAVOR=$FLAVOR"
  -e "SEKISHO_HF_TIMEOUT_SECONDS=$seconds" -e "SEKISHO_DEADLINE_RESERVE_MIN=$RESERVE")
# The options go before the image: everything after it is the container's command.
cmd=(hf jobs run "${opts[@]}" "$IMAGE" bash /job/scripts/gpu/hf/job.sh)
dry=(hf jobs run "${opts[@]}" --dry-run "$IMAGE" bash /job/scripts/gpu/hf/job.sh)

cat <<EOF

== The job ==
flavor:   $FLAVOR (2x NVIDIA H200 141 GB, 512 GB RAM, 46 vCPU, 6000 GB disk; one GPU is used)
price:    \$$((price_cents / 100)).$(printf '%02d' $((price_cents % 100)))/hour (hf jobs hardware, read 2026-12-04)
timeout:  $TIMEOUT = hard cost ceiling \$$((ceiling_cents / 100)).$(printf '%02d' $((ceiling_cents % 100)))
deadline: the job stops its step and collects $RESERVE min before the timeout (job.sh)
expected: about 3.5 to 5 hours, \$35 to \$50 (our estimate from upstream's figures; scripts/gpu/README.md)
policy:   SEKISHO_FIT_DIFFERS=$POLICY, pass mark $MARK
stage:    $stage ($((listed - 1)) files, mounted read-only at /job)
bucket:   hf://buckets/$BUCKET, mounted read-write at /out; results in run-<UTC time>/
image:    $IMAGE

Launch command:
  $(printf '%q ' "${cmd[@]}")

Before the first launch, create the private bucket (not run here):
  hf buckets create $BUCKET --private
Submitting also copies the staging directory (about 1 MB) into the private bucket
<your namespace>/jobs-artifacts, which hf creates if it is missing (huggingface_hub
HfApi.sync_job_volume). Use each staging directory for one launch only.

Watch, cancel, fetch (JOB_ID: printed at submission; RUN: see latest-run.txt in the bucket):
  hf jobs logs -f JOB_ID
  hf jobs inspect JOB_ID
  hf jobs cancel JOB_ID
  hf buckets cp hf://buckets/$BUCKET/latest-run.txt -
  hf buckets cp hf://buckets/$BUCKET/RUN/progress.log -
  hf buckets list $BUCKET/RUN -R
  hf buckets sync hf://buckets/$BUCKET/RUN ./m3-RUN
EOF

if [ "$go" = no ]; then
  echo
  echo "== hf dry run (submits nothing, uploads nothing) =="
  "${dry[@]}"
  echo
  echo "Dry run only. To submit: SEKISHO_ALLOW_HF_SPEND=yes SEKISHO_FIT_DIFFERS=own|stop $0 --stage $stage --go"
  echo "(the same settings as this dry run; the staging directory can be submitted once)"
  exit 0
fi

# ---- --go ----
[ "${SEKISHO_ALLOW_HF_SPEND:-}" = yes ] ||
  die "--go spends money (up to \$$((ceiling_cents / 100))): set SEKISHO_ALLOW_HF_SPEND=yes once the owner approved it"
info=$(hf buckets info "$BUCKET" --json 2>/dev/null) ||
  die "bucket $BUCKET not found or not readable. Create it first: hf buckets create $BUCKET --private"
python3 -I -c 'import json, sys; sys.exit(0 if json.loads(sys.argv[1]).get("private") is True else 1)' "$info" ||
  die "bucket $BUCKET is not private: the results stay private until the owner publishes them"
echo
echo "== submitting =="
date -u +%Y-%m-%dT%H:%M:%SZ >"$stage.launched"
"${cmd[@]}"
