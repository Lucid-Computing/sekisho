#!/usr/bin/env bash
# Checks that this machine can run the whole session: one GPU that run.sh accepts (compute
# capability 9.0, at least 80,000 MiB, under 2,048 MiB in use) that is an H100, or an H200 with a
# warning; 330 GB of available host memory, local disk, CPUs, and what cp_commit and cp_prove need
# from the OS. It writes nothing. The GPU is the first entry of CUDA_VISIBLE_DEVICES, else 0.
# Exit 0 if every check passes, 1 if any fails. Run it first, before anything long.
# Sources: examples/maverick/README.md "You need"; guide/performance.md "Machine";
# prover/docs/build.md "What you need" (FlashProve 9e2bdd8).
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"

fails=0 warns=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() {
  printf 'WARN  %s\n' "$*"
  warns=$((warns + 1))
}
fail() {
  printf 'FAIL  %s\n' "$*"
  fails=$((fails + 1))
}

MIN_DISK_GB=${SEKISHO_MIN_DISK_GB:-500}
MIN_CPUS=${SEKISHO_MIN_CPUS:-24}

# --- OS and CPU ---
os="$(uname -s) $(uname -m)"
if [ "$os" = "Linux x86_64" ]; then pass "OS: $os"; else fail "OS: $os (needs Linux x86-64)"; fi

if [ "$(uname -s)" = Linux ]; then
  kernel=$(uname -r)
  major=${kernel%%.*} rest=${kernel#*.} minor=${rest%%.*}
  if [ "$major" -gt 4 ] || { [ "$major" -eq 4 ] && [ "$minor" -ge 14 ]; }; then
    pass "kernel $kernel (needs 4.14 or later for MADV_WIPEONFORK)"
  else
    fail "kernel $kernel (needs 4.14 or later)"
  fi
fi

if [ -r /proc/cpuinfo ]; then
  if grep -qw sha_ni /proc/cpuinfo; then pass "CPU has the SHA extensions (sha_ni)"; else fail "CPU lacks sha_ni: cp_commit ends with 'Illegal instruction' (prover/docs/build.md)"; fi
  cpus=$(nproc 2>/dev/null || echo 0)
  if [ "$cpus" -ge "$MIN_CPUS" ]; then
    pass "CPUs: $cpus (needs $MIN_CPUS or more; upstream timed runs used 24)"
  else
    fail "CPUs: $cpus (needs $MIN_CPUS or more; upstream timed runs used 24 on the GPU's NUMA node)"
  fi
else
  fail "no /proc/cpuinfo: cannot check the SHA extensions or the CPU count"
fi

# --- Account ---
if [ "$(id -u)" = 0 ]; then
  fail "running as root: FlashProve's scripts must run under an ordinary account (run 01_root_setup.sh as root, then log in as its user)"
else
  pass "account: $(id -un)"
fi

# --- GPU ---
# run.sh check_gpu() accepts any GPU of compute capability 9.0 with at least 80,000 MiB and under
# 2,048 MiB in use (examples/maverick/run.sh lines 628-656). We also name the model: upstream
# measured only H100s, and the fit's float32 rounding "can differ between GPU models" (run.sh
# lines 1499-1504), which is checkpoint C3.
if command -v nvidia-smi >/dev/null 2>&1; then
  gpu=$(session_gpu)
  line=$(nvidia-smi --query-gpu=name,memory.total,memory.used,driver_version,compute_cap --format=csv,noheader,nounits -i "$gpu" 2>/dev/null | head -1 || true)
  IFS=',' read -r name total used driver cap <<<"$line"
  name=${name#"${name%%[! ]*}"} total=${total// /} used=${used// /} driver=${driver// /} cap=${cap// /}
  case $name in
  *H100*)
    pass "GPU $gpu: $name (upstream's GPU model)"
    case $name in
    *PCIe* | *NVL*) warn "GPU is $name: upstream's expected KL.bin digest was computed on H100 SXM-class hosts; fit rounding can differ by GPU model (run.sh lines 1499-1504, checkpoint C3)" ;;
    esac
    ;;
  *H200*) warn "GPU $gpu: $name. run.sh accepts it (compute capability 9.0), but upstream never measured an H200: the fit (KL.bin) may differ from expected.txt (run.sh lines 1499-1504). That is checkpoint C3; SEKISHO_FIT_DIFFERS decides what follows" ;;
  *) fail "GPU $gpu: '${name:-none}' (needs an H100, or an H200 with a warning)" ;;
  esac
  if [ "${total:-0}" -ge "$GPU_MIN_MIB" ] 2>/dev/null; then pass "GPU memory: ${total} MiB"; else fail "GPU memory: ${total:-?} MiB (needs at least 80,000)"; fi
  if [ "${used:-99999}" -lt "$GPU_MAX_USED_MIB" ] 2>/dev/null; then pass "GPU memory in use: ${used} MiB"; else fail "GPU memory in use: ${used:-?} MiB (run.sh and cp_prove refuse 2,048 MiB or more)"; fi
  if [ "${driver%%.*}" -ge 580 ] 2>/dev/null; then pass "driver $driver (CUDA 13 needs 580 or later; upstream ran 580.178.04)"; else fail "driver ${driver:-?} (needs 580 or later)"; fi
  if [ "$cap" = "$GPU_CAPABILITY" ]; then pass "compute capability $cap (sm_90a)"; else fail "compute capability ${cap:-?} (needs $GPU_CAPABILITY)"; fi
  # cp_commit and cp_prove start a second time without LD_LIBRARY_PATH, so the loader's own cache
  # must list the driver's library (run.sh check_gpu(); prover/docs/build.md "The driver's library").
  if /sbin/ldconfig -p 2>/dev/null | grep -qF 'libcuda.so.1 '; then
    pass "the loader lists libcuda.so.1 (ldconfig -p)"
  else
    fail "ldconfig -p lists no libcuda.so.1: in a container, 01_root_setup.sh registers the driver's directory"
  fi
  count=$(nvidia-smi --query-gpu=index --format=csv,noheader | wc -l | tr -d ' ')
  if [ -n "${CUDA_VISIBLE_DEVICES:-}" ]; then
    pass "GPUs on the host: $count; CUDA_VISIBLE_DEVICES=$CUDA_VISIBLE_DEVICES pins the session to $gpu"
  elif [ "$count" -gt 1 ]; then
    warn "GPUs on the host: $count, and CUDA_VISIBLE_DEVICES is not set: export it to one GPU's UUID (nvidia-smi -L) so every step uses the same one"
  else
    pass "GPUs on the host: 1"
  fi
else
  fail "nvidia-smi not found: no NVIDIA driver"
fi

# --- Host memory ---
if [ -r /proc/meminfo ]; then
  have=$(available_gb)
  total_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  if [ "$have" -ge "$COMMIT_MEMORY_GB" ]; then
    pass "host memory: $have GB available of $((total_kb * 1024 / 1000000000)) GB (commit needs $COMMIT_MEMORY_GB)"
  else
    fail "host memory: $have GB available (commit needs $COMMIT_MEMORY_GB, prove $PROVE_MEMORY_GB: examples/maverick/figures.txt)"
  fi
  limit=$(memory_limit_bytes)
  if [ -n "$limit" ] && [ "$limit" -lt $((total_kb * 1024)) ]; then
    warn "a container memory limit is set ($((limit / 1000000000)) GB); counted above. A limit on a parent cgroup is not seen (examples/maverick/README.md)"
  fi
else
  fail "no /proc/meminfo: cannot check host memory"
fi

# --- Disk ---
mkdir -p "$ROOT" 2>/dev/null || true
if [ -d "$ROOT" ]; then
  if df -P -B1 "$ROOT" >/dev/null 2>&1; then
    free_gb=$(($(df -P -B1 "$ROOT" | awk 'NR == 2 {print $4}') / 1000000000))
  else
    free_gb=$(($(df -P -k "$ROOT" | awk 'NR == 2 {print $4}') * 1024 / 1000000000))
  fi
  if [ "$free_gb" -ge "$MIN_DISK_GB" ]; then
    pass "disk: $free_gb GB free at $ROOT"
  elif [ "$free_gb" -ge 300 ]; then
    warn "disk: $free_gb GB free at $ROOT (upstream needs 245 GB; we plan $MIN_DISK_GB with venvs and margin)"
  else
    fail "disk: $free_gb GB free at $ROOT (needs at least 300 GB: 232.1 GB weights, 10 GB commit, venvs)"
  fi
  fstype=unknown
  if [ "$(uname -s)" = Linux ]; then fstype=$(stat -f -c %T "$ROOT" 2>/dev/null || echo unknown); fi
  case $fstype in
  nfs* | fuse* | ceph* | cifs* | smb* | 9p | lustre | gpfs | overlayfs | unknown)
    warn "file system at $ROOT is '$fstype': run.sh needs a local disk for the work directory, and cp_commit reads the 232 GB two or three times" ;;
  *) pass "file system at $ROOT: $fstype" ;;
  esac
fi
if [[ ! $ROOT =~ ^[A-Za-z0-9/._-]+$ ]] || [ "${#ROOT}" -gt 300 ]; then
  fail "SEKISHO_GPU_ROOT=$ROOT: only A-Z a-z 0-9 / . _ - and at most 300 characters (run.sh lines 386-391)"
fi

# --- MADV_WIPEONFORK (blocked by gVisor and some sandboxes: prover/docs/build.md) ---
# The kernel accepts MADV_WIPEONFORK only on private anonymous memory: on a shared mapping (Python's
# mmap.mmap(-1, n) default) every Linux answers EINVAL, so the test maps MAP_PRIVATE.
if [ "$(uname -s)" = Linux ] && command -v python3 >/dev/null 2>&1; then
  if wof=$(python3 -I -c '
import ctypes, errno, mmap, os, sys
libc = ctypes.CDLL(None, use_errno=True)
m = mmap.mmap(-1, mmap.PAGESIZE, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
addr = ctypes.addressof(ctypes.c_char.from_buffer(m))
advice = getattr(mmap, "MADV_WIPEONFORK", 18)
if libc.madvise(ctypes.c_void_p(addr), ctypes.c_size_t(mmap.PAGESIZE), advice) != 0:
    e = ctypes.get_errno()
    print(f"{errno.errorcode.get(e, e)}: {os.strerror(e)}")
    sys.exit(1)
' 2>&1); then
    pass "madvise(MADV_WIPEONFORK) allowed"
  else
    fail "madvise(MADV_WIPEONFORK) refused (${wof:-no detail}): cp_commit and cp_prove stop at start (gVisor and some sandboxes block it)"
  fi
fi

# --- Tools ---
for tool in curl git flock sha256sum ldd tmux make python3 gcc g++; do
  if command -v "$tool" >/dev/null 2>&1; then :; else fail "missing tool: $tool (01_root_setup.sh installs it)"; fi
done
if command -v g++ >/dev/null 2>&1; then
  gv=$(g++ -dumpfullversion 2>/dev/null || g++ -dumpversion)
  if [ "${gv%%.*}" -ge 13 ] 2>/dev/null; then pass "g++ $gv"; else fail "g++ $gv first on PATH (needs 13: prover/docs/build.md)"; fi
fi
if command -v python3 >/dev/null 2>&1 && python3 -m pip --version >/dev/null 2>&1; then pass "python3 -m pip present (for the CUDA packages)"; else fail "python3 -m pip missing (apt install python3-pip)"; fi

# --- Network ---
if command -v curl >/dev/null 2>&1; then
  if curl --silent --head --fail --max-time 15 "https://huggingface.co/$WEIGHTS_REPO/resolve/$WEIGHTS_REVISION/UD-Q4_K_XL/${WEIGHTS_STEM}-00005-of-00005.gguf" -o /dev/null -L; then
    pass "Hugging Face reachable: the pinned weight file answers"
  else
    fail "Hugging Face: the pinned weight file does not answer (network, or the revision is gone)"
  fi
fi

echo
echo "summary: $fails failed, $warns warnings"
if [ "$fails" -gt 0 ]; then
  echo "STOP: fix the failures, or release this machine before it costs more."
  exit 1
fi
echo "This machine passes. Next: 10_fetch_inputs.sh (and 20_build.sh in a second tmux window)."
