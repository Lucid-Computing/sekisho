#!/usr/bin/env bash
# Builds everything at the pin, as upstream does, and makes the calibration set:
#   1. nvcc 13.2.86 from NVIDIA's PyPI packages, hash-locked (prover/docs/build.md
#      "install-the-compiler"; locked file from inference-proofs systems/flashprove);
#   2. Python 3.13 for the fit, with FlashProve's hash-locked requirements.txt (torch 2.9.1+cu128:
#      the versions run.sh line 95 checks);
#   3. Python 3.13 for the integer model, with integrations/vllm/requirements.txt (vLLM 0.29.0,
#      torch 2.13.0), the package's tests/requirements.txt and the package itself
#      (integrations/vllm/integer_model/README.md "Install and quick start");
#   4. the three programs, in run.sh's order: verifier/build.sh, prover/build.sh,
#      weight_sums/build.sh (run.sh line 90); upstream measured 29 minutes on 11 cores;
#   5. calibration_set.npy in the weights directory, checked against its pinned sha256.
# Needs no GPU work, only the driver's libcuda for the link step. Idempotent: finished steps are
# skipped. Can run while 10_fetch_inputs.sh downloads the weights.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
need_not_root
[ -d "$FP/.git" ] || die "no FlashProve checkout: run 10_fetch_inputs.sh first (step 1 is quick)"
mkdir -p "$LOGS"
UV_VERSION=0.11.14

# ---- 1. nvcc 13.2.86 ----
if [ ! -x "$CUDA_DIR/nvidia/cu13/bin/nvcc" ]; then
  say "installing CUDA 13.2 Update 2 into $CUDA_DIR"
  rm -rf "$CUDA_DIR.part"
  mkdir "$CUDA_DIR.part"
  python3 -m pip install --no-cache-dir --require-hashes --target "$CUDA_DIR.part" \
    -r "$HERE/cuda-requirements.txt" >"$LOGS/cuda-pip.log" 2>&1 ||
    die "pip install of the CUDA packages failed: $LOGS/cuda-pip.log"
  lib=$CUDA_DIR.part/nvidia/cu13/lib
  for n in cublasLt cublas cudart; do ln -s "lib$n.so.13" "$lib/lib$n.so"; done
  mkdir "$lib/stubs"
  driver_lib=$(/sbin/ldconfig -p | awk '/libcuda\.so\.1 .*x86-64/ { print $NF; exit }')
  [ -n "$driver_lib" ] || die "no libcuda.so.1 from the NVIDIA driver (ldconfig -p)"
  ln -s "$driver_lib" "$lib/stubs/libcuda.so"
  chmod -R go-w "$CUDA_DIR.part"
  # The library links are relative and the stub link is absolute, so both survive the rename.
  mv "$CUDA_DIR.part" "$CUDA_DIR"
fi
"$CUDA_DIR/nvidia/cu13/bin/nvcc" --version | grep -q 'V13.2.86' || die "nvcc is not V13.2.86"
say "ok nvcc V13.2.86"

# ---- uv, for Python 3.13 (Ubuntu 22.04 and 24.04 ship 3.10 and 3.12) ----
UV=$ROOT/venv-uv/bin/uv
if [ ! -x "$UV" ]; then
  python3 -m venv "$ROOT/venv-uv"
  "$ROOT/venv-uv/bin/pip" install --quiet "uv==$UV_VERSION"
fi
export UV_PYTHON_INSTALL_DIR=$ROOT/python UV_CACHE_DIR=$ROOT/uv-cache

# ---- 2. the fit's Python ----
if [ ! -f "$VENV_FP/.sekisho-done" ]; then
  say "installing $VENV_FP (FlashProve requirements.txt, hash-locked)"
  rm -rf "$VENV_FP"
  "$UV" venv --quiet --python 3.13 "$VENV_FP"
  "$UV" pip install --python "$VENV_FP/bin/python" --require-hashes -r "$FP/requirements.txt" \
    >"$LOGS/venv-fp.log" 2>&1 || die "install failed: $LOGS/venv-fp.log"
  touch "$VENV_FP/.sekisho-done"
fi
"$VENV_FP/bin/python3" -c 'import sys, importlib.metadata as m, numpy, torch; print("Python %d.%d, torch %s, numpy %s, gguf %s" % (*sys.version_info[:2], torch.__version__, numpy.__version__, m.version("gguf")))' |
  tee "$LOGS/venv-fp-versions.txt"
grep -q '^Python 3.13, torch 2.9.1+cu128, numpy 2.3.5, gguf 0.19.0$' "$LOGS/venv-fp-versions.txt" ||
  die "the fit's Python does not have the versions run.sh line 95 checks"

# ---- 3. the integer model's Python ----
IMSRC=$FP/integrations/vllm/integer_model
if [ ! -f "$VENV_IM/.sekisho-done" ]; then
  say "installing $VENV_IM (vLLM 0.29.0 and the integer_model package, hash-locked)"
  rm -rf "$VENV_IM"
  "$UV" venv --quiet --python 3.13 "$VENV_IM"
  {
    "$UV" pip install --python "$VENV_IM/bin/python" --require-hashes -r "$FP/integrations/vllm/requirements.txt" &&
      "$UV" pip install --python "$VENV_IM/bin/python" --require-hashes -r "$IMSRC/tests/requirements.txt" &&
      "$UV" pip install --python "$VENV_IM/bin/python" --no-deps --no-build-isolation "$IMSRC"
  } >"$LOGS/venv-im.log" 2>&1 || die "install failed: $LOGS/venv-im.log"
  touch "$VENV_IM/.sekisho-done"
fi
"$VENV_IM/bin/python" -c 'import importlib.metadata as m, integer_model; print("integer-model", m.version("integer-model"), "torch", m.version("torch"), "vllm", m.version("vllm"))' |
  tee "$LOGS/venv-im-versions.txt"

# ---- 4. the programs ----
export PATH="$CUDA_DIR/nvidia/cu13/bin:$PATH"
if [ -x "$FP/prover/build/hc/cp_commit" ] && [ -x "$FP/prover/build/hc/cp_prove" ] &&
  [ -x "$FP/bin/cp_verify" ] && [ -x "$FP/bin/weight_sums" ]; then
  say "programs already built"
else
  start=$(date +%s)
  for script in verifier/build.sh prover/build.sh weight_sums/build.sh; do
    (cd "$FP" && umask 022 && logged "$LOGS/build-${script%%/*}.log" "$script") ||
      die "$script failed: $LOGS/build-${script%%/*}.log"
  done
  state_set BUILD_SECONDS "$(($(date +%s) - start))"
  say "build took $(($(date +%s) - start)) s"
fi
for p in prover/build/hc/cp_commit prover/build/hc/cp_prove prover/build/hc/cp_verify bin/cp_verify bin/weight_sums; do
  [ -x "$FP/$p" ] || die "missing $p after the build"
done
(cd "$FP" && sha256sum prover/build/hc/cp_commit prover/build/hc/cp_prove prover/build/hc/cp_verify bin/cp_verify bin/weight_sums) >"$LOGS/program-sha256.txt"
ldd "$FP/prover/build/hc/cp_prove" | grep -E 'libcuda|libcudart|libcublas' | tee "$LOGS/cp_prove-ldd.txt"

# ---- 5. the calibration set ----
set_file=$F/calibration_set.npy
if [ ! -f "$set_file" ]; then
  mkdir -p "$F"
  (umask 022 && "$VENV_FP/bin/python3" -Bs "$FP/scales/make_calibration_set.py" \
    "$INPUTS/wikitext-2-raw-v1-train.parquet" "$INPUTS/llama2-tokenizer.json" \
    "$INPUTS/llama4-tokenizer.json" "$set_file") 2>&1 | tee "$LOGS/calibration-set.log"
fi
check_sha256 "$set_file" "$CALIBRATION_SET_SHA256"
say "done: toolchain, programs and calibration set ready. Next: 30_fit_and_commit.sh once the weights are checked"
