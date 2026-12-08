# shellcheck shell=bash
# shellcheck disable=SC2034  # the variables below are used by the scripts that source this file
# Shared settings and helpers for the scripts in scripts/gpu. Sourced, never run.
# Every pinned value below cites its source at FlashProve 9e2bdd8 or in the inference-proofs
# adapter (systems/flashprove at the same pin). See scripts/gpu/README.md.

# ---- Pins -------------------------------------------------------------------------------------

FP_REPO_URL=https://github.com/anthropics/FlashProve.git
FP_COMMIT=9e2bdd8ff5bf9c62f18263d7dac189b0400b260c
# sha256 of `git archive --format=tar HEAD` at the pin (inference-proofs systems/flashprove/inputs.lock).
FP_ARCHIVE_SHA256=b4af4c3070fece9b5264fd02cae3a9a1c27f215c052c783bc949ce7dbab56c48

# The public 4-bit weights (examples/maverick/run.sh lines 73-79; weights.sha256; the same five
# digests are pinned in inference-proofs workloads/fp-maverick-w1024-b1.yaml).
WEIGHTS_REPO=unsloth/Llama-4-Maverick-17B-128E-Instruct-GGUF
WEIGHTS_REVISION=41032e5471dd6ea5b349062d978626215d6c5bba
WEIGHTS_STEM=Llama-4-Maverick-17B-128E-Instruct-UD-Q4_K_XL
WEIGHTS_TOTAL_BYTES=232134674688
WEIGHTS_SHA256=(
  "6e2b84934ae72ce77611e0612f7b3cccaf75b363c630f45a8faafccea999562a  ${WEIGHTS_STEM}-00001-of-00005.gguf"
  "d8e9f010b88c8cea88753d90467431da241f997ff3cf2cc7d958cfd9e0c9f8ca  ${WEIGHTS_STEM}-00002-of-00005.gguf"
  "2f74972e1b1ea1fc28f370e87533a8e509a34febab7fa6afb0923118d50930df  ${WEIGHTS_STEM}-00003-of-00005.gguf"
  "5dbe3bdc6c29830655f7c71e9b05766cc161307eff405dc9875d8becaff21aa0  ${WEIGHTS_STEM}-00004-of-00005.gguf"
  "a7dc3e15efbd08d0c6fedbf7be73cecabeb4b8120cde5af1b8abc46c9852cb72  ${WEIGHTS_STEM}-00005-of-00005.gguf"
)

# The calibration inputs (scales/make_calibration_set.py INPUTS). Meta's two tokenizer
# repositories are gated; these ungated copies have the same sha256 (inference-proofs inputs.lock).
CALIBRATION_INPUTS=(
  "wikitext-2-raw-v1-train.parquet e83889baabc497075506f91975be5fac0d45c5290b6b20582c8cd1e853d0c9f7 https://huggingface.co/datasets/Salesforce/wikitext/resolve/b08601e04326c79dfdd32d625aee71d232d685c3/wikitext-2-raw-v1/train-00000-of-00001.parquet"
  "llama2-tokenizer.json bcd04f0eadf90287bd26e1a183ac487d8a141b09b06aecb7725bbdd343640f2e https://huggingface.co/TheBloke/Llama-2-7B-Chat-fp16/resolve/4594bf11fd5c66a9021d20f5ae5f3a246ce388a1/tokenizer.json"
  "llama4-tokenizer.json 172c9eb4beafc72601690da3ccfcede5c2e6806a8d5ec1fca33e22acea8023a4 https://huggingface.co/unsloth/Llama-4-Maverick-17B-128E-Instruct/resolve/86c5ecb6f2fbddf604c60120125fb202e09f2556/tokenizer.json"
)
# scales/make_calibration_set.py SET_SHA256, and run.sh line 93.
CALIBRATION_SET_SHA256=a2ce04bd55b1b6fa2b9148744e087f5a2a484c1b3d525ea9fb2fc1ab8c6c2c02

# examples/maverick/expected.txt: the published commitment, made with -public-weights and
# examples/maverick/public-seed.bin (README.md "The seed is published").
PUBLISHED_COMMITMENT_ID=c7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46
PUBLISHED_WSUMS_SHA256=689cd1d0e84e6c6059cd1c4056c8532a436d88f7fa3803d835d2964be33eb519
PUBLISHED_KL_SHA256=df29bd823d62431945c3124138ed52e1f677db9224c4196505a91663ac48ab1a
PUBLISHED_KEY_SHA256=178d8814def56f88fae45f273c7f70152dac887ddc9075b6aca2f895c24c7c38
PUBLISHED_LEAF0_SHA256=e9dea311bb78bba70e6ec5db0196d5c4eba57498b0e8e4321d313025896c8dd0
PUBLIC_SEED_SHA256=630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd
# The published KL.bin digest, never changed. PUBLISHED_KL_SHA256 above can be changed by
# state_load after an own fit (see there); compare against this one to tell published from own.
PINNED_KL_SHA256=$PUBLISHED_KL_SHA256

# The GPUs that FlashProve's run.sh accepts (check_gpu(), examples/maverick/run.sh lines 628-656):
# compute capability 9.0, at least 80,000 MiB, under 2,048 MiB in use.
GPU_CAPABILITY=9.0
GPU_MIN_MIB=80000
GPU_MAX_USED_MIB=2048

# Host memory that examples/maverick/figures.txt asks for (commit_memory, prove_memory), and what
# the integer model needs (integrations/vllm/integer_model/OPERATING.md "Full size": 238 GB).
COMMIT_MEMORY_GB=330
PROVE_MEMORY_GB=290
SCORE_MEMORY_GB=250

# ---- Paths ------------------------------------------------------------------------------------

# Everything lives below SEKISHO_GPU_ROOT. Its full path may hold only A-Z a-z 0-9 / . _ -
# (run.sh lines 386-391: cp_prove takes HOME and TMPDIR below the work directory only in that form).
ROOT=${SEKISHO_GPU_ROOT:-$HOME/sekisho-gpu}
FP=$ROOT/flashprove          # FlashProve checkout at the pin
INPUTS=$ROOT/inputs          # calibration inputs
F=$ROOT/weights              # run.sh's weights directory
M=$ROOT/work                 # run.sh's work directory
CUDA_DIR=$ROOT/cuda-13.2.86  # nvcc 13.2.86 from NVIDIA's PyPI packages (prover/docs/build.md)
VENV_FP=$ROOT/venv-fp        # Python 3.13 + FlashProve requirements.txt (torch 2.9.1): the fit
VENV_IM=$ROOT/venv-im        # Python 3.13 + integrations/vllm requirements + integer_model
REQUESTS=${SEKISHO_REQUESTS:-$ROOT/requests}
SCORE=$ROOT/score
PROVE=$ROOT/prove
COLLECT=$ROOT/collect
LOGS=$ROOT/logs
STATE=$ROOT/state.env        # key=value lines written by the scripts
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# ---- Helpers ----------------------------------------------------------------------------------

say() { printf '%s %s\n' "[$(date -u +%H:%M:%S)]" "$*"; }
die() {
  printf '%s STOP: %s\n' "[$(date -u +%H:%M:%S)]" "$*" >&2
  exit 1
}

need_linux() {
  [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] ||
    die "this script runs on the Linux x86-64 GPU host only (here: $(uname -s) $(uname -m))"
}

need_not_root() {
  [ "$(id -u)" != 0 ] ||
    die "do not run as root (FlashProve examples/maverick/README.md 'You need'); run 01_root_setup.sh, then log in as the user it made"
}

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

# Exact sha256 check of one file. Usage: check_sha256 FILE HEX
check_sha256() {
  local got
  got=$(sha256_of "$1")
  [ "$got" = "$2" ] || die "$1: sha256 $got, expected $2"
  say "ok sha256 $(basename "$1")"
}

# The container's memory limit in bytes, or nothing if none is seen: cgroup v2 memory.max, else
# cgroup v1 memory.limit_in_bytes (a v1 "no limit" is a huge number, about 2^63; it is ignored).
# As in run.sh, a limit on a cgroup above the container's is not seen.
memory_limit_bytes() {
  local limit=''
  if [ -r /sys/fs/cgroup/memory.max ]; then
    limit=$(cat /sys/fs/cgroup/memory.max)
  elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
    limit=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes)
  fi
  if [[ $limit =~ ^[0-9]{1,15}$ ]]; then echo "$limit"; fi
}

# Available host memory in GB (10^9 bytes): the smaller of MemAvailable and the container's limit
# minus usage, as examples/maverick/run.sh available_memory() counts it (file cache not in use).
# Under cgroup v1, or if usage cannot be read, the limit itself counts, as in run.sh.
available_gb() {
  local kb avail limit current file=0 free
  kb=$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)
  avail=$((kb * 1024))
  limit=$(memory_limit_bytes)
  if [ -n "$limit" ]; then
    free=$limit
    if [ -r /sys/fs/cgroup/memory.current ]; then
      current=$(cat /sys/fs/cgroup/memory.current)
      if [ -r /sys/fs/cgroup/memory.stat ]; then
        file=$(awk '$1 == "active_file" || $1 == "inactive_file" {s += $2} END {print s + 0}' /sys/fs/cgroup/memory.stat)
      fi
      free=$((limit - current + file))
    fi
    if [ "$free" -lt "$avail" ]; then avail=$free; fi
  fi
  echo $((avail / 1000000000))
}

need_memory_gb() {
  local have
  have=$(available_gb)
  [ "$have" -ge "$1" ] || die "$2 needs $1 GB of available host memory; $have GB available. Wait for earlier programs to exit (a full-size cp_prove is slow to exit: docs/service.md '-huge-pages')"
  say "ok memory: $have GB available, $2 needs $1 GB"
}

# The GPU the session uses: the first entry of CUDA_VISIBLE_DEVICES (a number or a UUID), else 0,
# as run.sh check_gpu() reads it.
session_gpu() {
  local gpu=${CUDA_VISIBLE_DEVICES:-0}
  echo "${gpu%%,*}"
}

# The UUID of the first GPU that run.sh would accept: compute capability 9.0, at least 80,000 MiB,
# under 2,048 MiB in use. Prints nothing if there is none. A UUID, not an index: run.sh starts
# again under `env -i` and keeps CUDA_VISIBLE_DEVICES but not CUDA_DEVICE_ORDER, so an index could
# name another GPU in CUDA's order than in nvidia-smi's.
first_idle_gpu() {
  nvidia-smi --query-gpu=uuid,compute_cap,memory.total,memory.used --format=csv,noheader,nounits 2>/dev/null |
    awk -F', *' -v cap="$GPU_CAPABILITY" -v min="$GPU_MIN_MIB" -v max="$GPU_MAX_USED_MIB" \
      '$2 == cap && $3 + 0 >= min && $4 + 0 < max { print $1; exit }'
}

# cp_prove refuses to start while more than 2 GiB of GPU memory is in use
# (integrations/vllm/README.md, --stop-vllm-to-prove).
need_gpu_idle() {
  local used
  used=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits -i "$(session_gpu)" | head -1 | tr -d ' ')
  [ "${used:-99999}" -lt "$GPU_MAX_USED_MIB" ] || die "GPU memory in use: ${used} MiB (must be under $GPU_MAX_USED_MIB). Stop the process that holds it"
  say "ok GPU idle: ${used} MiB in use"
}

# Prepends the pinned CUDA compiler and the fit's Python to PATH.
use_toolchain() {
  [ -x "$CUDA_DIR/nvidia/cu13/bin/nvcc" ] || die "nvcc missing: run 20_build.sh"
  [ -x "$VENV_FP/bin/python3" ] || die "$VENV_FP missing: run 20_build.sh"
  export PATH="$VENV_FP/bin:$CUDA_DIR/nvidia/cu13/bin:$PATH"
}

state_set() { # KEY VALUE: records one value in $STATE, replacing an earlier one
  mkdir -p "$ROOT"
  touch "$STATE"
  # Locked: 10_fetch_inputs.sh and 20_build.sh can run at once (scripts/gpu/hf/job.sh does).
  (
    flock 8
    grep -v "^$1=" "$STATE" >"$STATE.tmp.$$" || true
    printf '%s=%q\n' "$1" "$2" >>"$STATE.tmp.$$"
    mv "$STATE.tmp.$$" "$STATE"
  ) 8>>"$STATE.lock"
}

state_load() {
  # shellcheck disable=SC1090
  if [ -f "$STATE" ]; then source "$STATE"; fi
  # After an own fit (30_fit_and_commit.sh with SEKISHO_FIT_DIFFERS=own) the commitment covers our
  # KL.bin, so the loader in 40_score.sh, which checks KL.bin against PUBLISHED_KL_SHA256, must
  # check ours. COMMITMENT_SOURCE=own in state.env and logs/commitment-source.txt record that the
  # ID is our own; PINNED_KL_SHA256 keeps the published digest.
  if [ "${COMMITMENT_SOURCE:-}" = own ] && [[ ${OWN_KL_SHA256:-} =~ ^[0-9a-f]{64}$ ]]; then
    PUBLISHED_KL_SHA256=$OWN_KL_SHA256
  fi
}

# Runs one command, with its output to the screen and to a log, and returns its exit status.
logged() { # LOGFILE COMMAND...
  local log=$1
  shift
  mkdir -p "$(dirname "$log")"
  say "run: $*  (log: $log)"
  set +e
  "$@" 2>&1 | tee -a "$log"
  local status=${PIPESTATUS[0]}
  set -e
  return "$status"
}

# Newest directory NAME.N below DIR (run.sh numbers fit.N, commitment.N, proof.N).
newest() { # DIR NAME
  find "$1" -maxdepth 1 -type d -name "$2.*" -printf '%f\n' 2>/dev/null |
    sed -n "s/^$2\.\([0-9][0-9]*\)$/\1/p" | sort -n | tail -1 | sed "s/^/$2./"
}

run_sh() { # STAGE: one stage of FlashProve's examples/maverick/run.sh, from the checkout's top
  (cd "$FP" && logged "$LOGS/run.sh-$1.log" bash examples/maverick/run.sh "$1" "$M" --weights "$F")
}
