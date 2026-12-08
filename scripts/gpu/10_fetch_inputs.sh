#!/usr/bin/env bash
# Fetches every input of the session and checks each by sha256:
#   1. FlashProve at the pin, checked by commit and by the sha256 of `git archive`;
#   2. the three calibration inputs (scales/make_calibration_set.py INPUTS);
#   3. the five public 4-bit weight files (232.1 GB) through run.sh's own stages download and
#      checksums, after declaring them public (examples/maverick/README.md "Run it", line 2).
# Idempotent: a second call checks what is there and fetches only what is missing. The weight
# download can run while 20_build.sh builds (it uses the work directory; the build does not).
# Exit status: 0 done; 5 run.sh checksums found a weight file that is not the published one
# (checkpoint C2; scripts/gpu/hf/job.sh never retries it); 1 any other stop, such as a failed
# download (a new call resumes it).
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
need_not_root
mkdir -p "$ROOT" "$LOGS"

# ---- 1. FlashProve at the pin ----
if [ ! -d "$FP/.git" ]; then
  say "fetching FlashProve $FP_COMMIT"
  git init -q "$FP"
  git -C "$FP" remote add origin "$FP_REPO_URL"
  git -C "$FP" fetch -q --depth 1 origin "$FP_COMMIT"
  git -C "$FP" -c advice.detachedHead=false checkout -q FETCH_HEAD
fi
[ "$(git -C "$FP" rev-parse HEAD)" = "$FP_COMMIT" ] || die "$FP is not at $FP_COMMIT"
[ -z "$(git -C "$FP" status --porcelain --untracked-files=no)" ] || die "$FP has changed tracked files"
got=$(git -C "$FP" archive --format=tar HEAD | sha256sum | cut -d' ' -f1)
[ "$got" = "$FP_ARCHIVE_SHA256" ] || die "git archive sha256 $got, expected $FP_ARCHIVE_SHA256 (inference-proofs inputs.lock)"
say "ok FlashProve at $FP_COMMIT, archive sha256 $got"

# Our pins must equal what the checkout itself publishes.
diff <(printf '%s\n' "${WEIGHTS_SHA256[@]}") "$FP/examples/maverick/weights.sha256" >/dev/null ||
  die "examples/maverick/weights.sha256 differs from the pins in lib.sh"
grep -qx "$PUBLISHED_COMMITMENT_ID  commitment-id" "$FP/examples/maverick/expected.txt" ||
  die "examples/maverick/expected.txt has another commitment ID than lib.sh"
grep -qx "$PUBLISHED_KL_SHA256  config/KL.bin" "$FP/examples/maverick/expected.txt" ||
  die "examples/maverick/expected.txt has another KL.bin digest than lib.sh"
check_sha256 "$FP/examples/maverick/public-seed.bin" "$PUBLIC_SEED_SHA256"

# ---- 2. Calibration inputs ----
mkdir -p "$INPUTS"
for entry in "${CALIBRATION_INPUTS[@]}"; do
  read -r name sum url <<<"$entry"
  if [ ! -f "$INPUTS/$name" ]; then
    say "fetching $name"
    curl --fail --location --silent --show-error --retry 3 -o "$INPUTS/$name.part" "$url"
    mv "$INPUTS/$name.part" "$INPUTS/$name"
  fi
  check_sha256 "$INPUTS/$name" "$sum"
done

# ---- 3. Weights ----
if [ "${SEKISHO_SKIP_WEIGHTS:-0}" = 1 ]; then
  say "SEKISHO_SKIP_WEIGHTS=1: weights not fetched"
  exit 0
fi
# The declarations that the weights are public: README.md "Run it", second line, verbatim in
# effect (one file NAME.weights-are-public per weight file, holding "SHA256  NAME", made with
# O_EXCL and no link following). cp_commit with -public-weights requires them
# (docs/operators-duties.md "Declaring a model file's weights public").
(
  umask 022
  mkdir -p "$F"
  while read -r sum name; do
    marker="$F/$name.weights-are-public"
    if [ -f "$marker" ]; then
      [ "$(cat "$marker")" = "$sum  $name" ] || die "$marker holds something else"
      continue
    fi
    python3 -I -c 'import os, sys; sys.tracebacklimit = 0; os.write(os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644), (sys.argv[2] + "\n").encode())' "$marker" "$sum  $name"
  done <"$FP/examples/maverick/weights.sha256"
)
say "ok declarations: the five weight files are declared public"

if [ "$(state_load && echo "${WEIGHTS_CHECKED:-}")" = yes ]; then
  say "weights already checked by an earlier call; delete WEIGHTS_CHECKED from $STATE to check again"
  exit 0
fi
start=$(date +%s)
say "downloading 232.1 GB through run.sh download (five curl loops; resumes partial files)"
run_sh download || die "run.sh download failed: see $LOGS/run.sh-download.log; run this script again to resume"
say "download took $(($(date +%s) - start)) s"
if ! run_sh checksums; then
  # Exit 5, not 1: a wrong file is checkpoint C2, and scripts/gpu/hf/job.sh does not retry it.
  printf '%s STOP: %s\n' "[$(date -u +%H:%M:%S)]" "run.sh checksums failed: a weight file is not the published one (checkpoint C2). Delete it and run this script again" >&2
  exit 5
fi
state_set WEIGHTS_CHECKED yes
state_set DOWNLOAD_SECONDS "$(($(date +%s) - start))"
say "done: inputs fetched and checked. Next: 20_build.sh (if not running), then 30_fit_and_commit.sh"
