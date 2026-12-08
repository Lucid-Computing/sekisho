#!/usr/bin/env bash
# shellcheck disable=SC2153  # COMMITMENT_DIR and the other state variables come from state_load
# Gathers everything worth keeping from the session into one directory and one tar file, with a
# sha256 list and manifest entries in the entry format of fixtures/manifest.json (name, kind,
# sha256, size, release_url, made_by: command, commit, dirty, host, date). Copies: the commitment ID, the three public configuration files, the public key
# directory ivk/, wsums.txt and fold.txt, cp_commit's log, our requests, the scores, the proofs
# and their token files, every cp_verify log, upstream's example proof, and all logs and timings.
# Never copies the secret key directory isk/ (2.15 GB; with the published seed anyone can
# regenerate it, but there is no reason to move it), the weights, the calibration set or the
# virtual environments.
#   SEKISHO_HOST_LABEL="Lucid, machine name"   recorded as the host (set it!). On a rented
#                                              fallback machine: "provider, instance type, region"
#   SEKISHO_STAGE_INFO=FILE   when the scripts are a staged copy, not a git checkout (scripts/gpu/hf/
#                             job.sh sets it): the Sekisho commit and dirty flag come from this file
#   70_collect.sh --destroy-isk                             also deletes isk/ after collecting
# The manifest entries name the command that made each file: run.sh's commit for the published
# route, or the exact cp_commit call in commitment.N/command.txt, marked "own fit", for an own fit.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
state_load
[ -n "${COMMITMENT_ID:-}" ] || die "nothing to collect: no commitment recorded"

stamp=$(date -u +%Y%m%dT%H%M%SZ)
name=sekisho-gpu-$stamp
out=$COLLECT/$name
mkdir -p "$out"/{commitment/config,commitment/ivk,requests,scores,proofs,verify,upstream-example,logs}

# ---- the commitment ----
echo "$COMMITMENT_ID" >"$out/commitment/commitment-id.txt"
cp "$CONFIG_DIR"/{policy.txt,KL.bin,layout.txt} "$out/commitment/config/"
cp -r "$IVK_DIR"/. "$out/commitment/ivk/"
cp "$COMMITMENT_DIR/cp_commit.log" "$out/commitment/"
# The exact cp_commit call, when this script's own-fit route made it (30_fit_and_commit.sh writes
# command.txt there; run.sh's commit does not), and the record of where the ID comes from.
if [ -f "$COMMITMENT_DIR/command.txt" ]; then cp "$COMMITMENT_DIR/command.txt" "$out/commitment/"; fi
if [ -f "$LOGS/commitment-source.txt" ]; then cp "$LOGS/commitment-source.txt" "$out/commitment/"; fi
cp "$FIT_DIR/model/wsums.txt" "$FIT_DIR/model/fold.txt" "$out/commitment/"
cp "$FP/examples/maverick/public-seed.bin" "$out/commitment/"
find "$out/commitment/ivk" -type l | grep -q . && die "a link in ivk/: refuse to package it (docs/verifying.md)"

# ---- requests, scores, proofs, checks ----
cp "$REQUESTS"/*.req "$REQUESTS"/expected.tsv "$out/requests/"
for f in tokens.json template.json sha256sums.txt; do [ -f "$REQUESTS/$f" ] && cp "$REQUESTS/$f" "$out/requests/"; done
if [ -n "${SCORE_DIR:-}" ]; then
  for f in scores.tsv summary.json score.log set.tsv evaluate.log m1-check5.pass; do
    if [ -f "$SCORE_DIR/$f" ]; then cp "$SCORE_DIR/$f" "$out/scores/"; fi
  done
fi
if [ -n "${PROVE_DIR:-}" ]; then
  find "$PROVE_DIR" -path '*/out/*' \( -name '*.proof' -o -name '*.y' -o -name '*.failed' \) -type f -exec cp {} "$out/proofs/" \;
  find "$PROVE_DIR" \( -name cp_prove.log -o -name command.txt -o -name seconds.txt -o -name requests.sha256 \) -type f |
    while read -r f; do cp "$f" "$out/proofs/$(basename "$(dirname "$f")")-$(basename "$f")"; done
fi
if [ -n "${VERIFY_DIR:-}" ]; then cp "$VERIFY_DIR"/*.log "$VERIFY_DIR/verify.tsv" "$VERIFY_DIR/zero.y" "$out/verify/"; fi
proof=$(newest "$M" proof)
if [ -n "$proof" ]; then
  cp "$M/$proof/in/example.req" "$M/$proof/out/example.y" "$M/$proof/out/example.proof" "$out/upstream-example/" 2>/dev/null || true
  cp "$M/$proof/cp_verify.log" "$M/$proof/cp_prove.log" "$out/upstream-example/" 2>/dev/null || true
fi
cp -r "$LOGS"/. "$out/logs/"
[ -d "$M/logs" ] && cp -r "$M/logs" "$out/logs/run.sh-logs"
cp "$STATE" "$out/state.env"

# ---- the host ----
{
  echo "label: ${SEKISHO_HOST_LABEL:-UNSET: set SEKISHO_HOST_LABEL to Lucid, machine name}"
  echo "date_utc: $stamp"
  echo "flashprove_commit: $(git -C "$FP" rev-parse HEAD)"
  repo=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || true)
  stage_info=${SEKISHO_STAGE_INFO:-}
  if [ -n "$repo" ]; then
    echo "sekisho_commit: $(git -C "$repo" rev-parse HEAD)"
    echo "sekisho_dirty: $(test -z "$(git -C "$repo" status --porcelain)" && echo no || echo yes)"
    echo "sekisho_source: git checkout $repo"
  elif [ -n "$stage_info" ] && [ -f "$stage_info" ]; then
    # A staged copy (scripts/gpu/hf/stage.sh): STAGE-INFO records the commit it was staged from,
    # and whether scripts/gpu, score_set.py or fixtures/score-set had uncommitted changes.
    commit=$(sed -n 's/^sekisho_commit: //p' "$stage_info" | head -1)
    dirty=$(sed -n 's/^sekisho_dirty: \([a-z]*\).*/\1/p' "$stage_info" | head -1)
    echo "sekisho_commit: ${commit:-unknown}"
    echo "sekisho_dirty: ${dirty:-unknown}"
    echo "sekisho_source: staged copy, STAGE-INFO staged_utc $(sed -n 's/^staged_utc: //p' "$stage_info" | head -1)"
    cp "$stage_info" "$out/STAGE-INFO"
  else
    echo "sekisho_commit: unknown (scripts not in a git checkout, and no SEKISHO_STAGE_INFO)"
    echo "sekisho_dirty: unknown"
  fi
  echo "commitment_source: ${COMMITMENT_SOURCE:-unknown}"
  echo "uname: $(uname -a)"
  grep PRETTY_NAME /etc/os-release || true
  echo "gpu: $(nvidia-smi --query-gpu=name,memory.total,driver_version,vbios_version,compute_cap --format=csv,noheader -i "${CUDA_VISIBLE_DEVICES:-0}" 2>/dev/null || echo unknown)"
  echo "cpu: $(lscpu | sed -n 's/^Model name: *//p') x $(nproc)"
  echo "memory_total_gb: $(($(awk '/^MemTotal:/ {print $2}' /proc/meminfo) * 1024 / 1000000000))"
  # A cgroup v2 memory limit, when the session runs in a container (Hugging Face Jobs).
  limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo max)
  if [[ $limit =~ ^[0-9]+$ ]]; then echo "memory_limit_gb: $((limit / 1000000000))"; fi
  echo "nvcc: $("$CUDA_DIR/nvidia/cu13/bin/nvcc" --version | tail -2 | head -1)"
  echo "gcc: $(gcc -dumpfullversion)"
  cat "$LOGS/venv-fp-versions.txt" "$LOGS/venv-im-versions.txt" 2>/dev/null || true
  echo "timings_seconds: download=${DOWNLOAD_SECONDS:-?} build=${BUILD_SECONDS:-?} fit=${FIT_SECONDS:-?} commit=${COMMIT_SECONDS:-?} score=${SCORE_SECONDS:-?} prove=${PROVE_SECONDS:-?}"
} >"$out/host.txt"

# ---- sha256 list and manifest entries ----
(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum) >"$out/SHA256SUMS"
python3 -I - "$out" <<'PY'
import hashlib, json, sys
from datetime import datetime
from pathlib import Path

out = Path(sys.argv[1])
host = dict(line.split(": ", 1) for line in (out / "host.txt").read_text().splitlines() if ": " in line)
date = datetime.strptime(host["date_utc"], "%Y%m%dT%H%M%SZ").strftime("%Y-%m-%dT%H:%M:%SZ")
dirty = {"no": False, "yes": True}.get(host.get("sekisho_dirty", ""))
machine = (
    f"{host.get('label')}; GPU {host.get('gpu')}; CPU {host.get('cpu')}; "
    f"{host.get('memory_total_gb')} GB host memory"
    + (f", {host['memory_limit_gb']} GB container memory limit" if host.get("memory_limit_gb") else "")
)
# The requests are built by make score-set where the scripts were staged, not on this machine.
stage = {}
if (out / "STAGE-INFO").is_file():
    stage = dict(l.split(": ", 1) for l in (out / "STAGE-INFO").read_text().splitlines() if ": " in l)
if stage:
    request_host = "the machine that ran make score-set and staged the job (scripts/gpu/hf/stage.sh)"
    request_date = stage.get("staged_utc", date)
else:
    request_host, request_date = machine, date
prove_cmd = " | ".join(p.read_text().strip() for p in sorted((out / "proofs").glob("*command.txt")))
prove_cmd = prove_cmd or "see proofs/*command.txt"
source = host.get("commitment_source", "unknown")
config_cmd = "examples/maverick/run.sh fit (scales/calibrate.py, scales/words_to_policy.py)"
if source == "own":
    # 30_fit_and_commit.sh with SEKISHO_FIT_DIFFERS=own: run.sh fit stopped on KL.bin (checkpoint
    # C3), and cp_commit ran directly with run.sh's flags; its exact call is in command.txt.
    own = "own fit, not FlashProve's published ID: "
    command_file = out / "commitment" / "command.txt"
    if command_file.is_file():
        commit_cmd = own + command_file.read_text().strip()
    else:
        commit_cmd = own + "UNKNOWN: commitment/command.txt is missing; see commitment/commitment-source.txt"
    config_cmd = own + config_cmd + "; KL.bin differs from examples/maverick/expected.txt"
elif source == "published":
    commit_cmd = (
        "examples/maverick/run.sh fit, commit: cp_commit -weights WEIGHTS -config fit.N/config -M 1 "
        "-ivk commitment.N/ivk -isk commitment.N/isk -public-weights examples/maverick/public-seed.bin"
    )
else:
    # Never guess the route: a wrong command in the record is worse than an open one.
    commit_cmd = f"UNKNOWN (commitment_source {source!r}): see commitment/commitment-source.txt"
request_cmd = "make score-set (cd pipeline && uv run python -m sekisho.score_set build)"
entries = []
def add(path: Path, kind: str, command: str, where: str | None = None, when: str | None = None) -> None:
    data = path.read_bytes()
    entries.append({
        "name": str(path.relative_to(out)),
        "kind": kind,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
        "release_url": None,
        "made_by": {
            "command": command,
            "commit": {"sekisho": host.get("sekisho_commit"), "flashprove": host.get("flashprove_commit")},
            "dirty": dirty,
            "host": where or machine,
            "date": when or date,
        },
    })
proofs = sorted((out / "proofs").glob("*.proof"))
for p in proofs:
    add(p, "proof", prove_cmd)
    if p.with_suffix(".y").is_file():
        add(p.with_suffix(".y"), "token-file", prove_cmd)
    req = out / "requests" / (p.stem + ".req")
    if req.is_file():
        add(req, "request", request_cmd, request_host, request_date)
for p in sorted((out / "commitment" / "ivk").rglob("*")):
    if p.is_file():
        add(p, "ivk", commit_cmd)
for p in sorted((out / "commitment" / "config").glob("*")):
    add(p, "config", config_cmd)
add(out / "commitment" / "commitment-id.txt", "commitment-id", commit_cmd)
(out / "manifest-entries.json").write_text(json.dumps(entries, indent=2) + "\n")
print(f"{len(entries)} manifest entries")
PY

tar -C "$COLLECT" -cf "$COLLECT/$name.tar" "$name"
sha256sum "$COLLECT/$name.tar" >"$COLLECT/$name.tar.sha256"
say "collected: $COLLECT/$name.tar ($(du -h "$COLLECT/$name.tar" | cut -f1)); sha256 in $name.tar.sha256"
say "copy back from your machine: rsync -av --progress USER@HOST:$COLLECT/$name.tar* ."

if [ "${1:-}" = --destroy-isk ]; then
  [ -d "${ISK_DIR:-}" ] || die "no isk directory recorded"
  rm -rf -- "$ISK_DIR"
  say "deleted $ISK_DIR (the commitment can be regenerated from the public files and the published seed)"
fi
