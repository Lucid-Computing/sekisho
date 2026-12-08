#!/usr/bin/env bash
# Run once as root on a fresh Ubuntu 22.04 or 24.04 GPU host, or inside a container that runs as
# root (a Hugging Face Job, scripts/gpu/hf/job.sh). Installs the OS packages the build needs
# (prover/docs/build.md: gcc and g++ 13, make, python3 with pip, flock) and makes an ordinary
# account for the session, because FlashProve's scripts must not run as root
# (examples/maverick/README.md "You need"). Needs neither systemd nor sudo. Idempotent. Usage:
#   sudo bash scripts/gpu/01_root_setup.sh [USER [WORK_DIR]]     (default user: sekisho)
# With WORK_DIR it also creates that directory (the session's SEKISHO_GPU_ROOT) and gives it to
# USER, mode 755: run.sh rejects a work directory that others can write in.
set -euo pipefail

[ "$(id -u)" = 0 ] || {
  echo "run this one script as root" >&2
  exit 1
}
user=${1:-sekisho}
work=${2:-}
# shellcheck source=/dev/null
. /etc/os-release
echo "OS: $PRETTY_NAME"

export DEBIAN_FRONTEND=noninteractive
apt-get update
# bsdextrautils: column (60_verify_and_negative.sh); util-linux: flock, runuser, lscpu.
apt-get install -y --no-install-recommends ca-certificates curl git tmux make python3 python3-pip \
  python3-venv util-linux bsdextrautils binutils file rsync
case $VERSION_ID in
24.04) apt-get install -y --no-install-recommends g++-13 gcc-13 ;;
22.04)
  # Ubuntu 22.04 ships gcc 11; gcc 13 comes from the toolchain PPA.
  apt-get install -y --no-install-recommends software-properties-common
  add-apt-repository -y ppa:ubuntu-toolchain-r/test
  apt-get update
  apt-get install -y --no-install-recommends g++-13 gcc-13
  ;;
*) echo "untested OS version $VERSION_ID: install gcc and g++ 13 yourself" >&2 ;;
esac
# gcc and g++ 13 must be first on PATH (prover/docs/build.md).
update-alternatives --install /usr/bin/gcc gcc /usr/bin/gcc-13 130
update-alternatives --install /usr/bin/g++ g++ /usr/bin/g++-13 130

# cp_commit and cp_prove start a second time without LD_LIBRARY_PATH, so the loader's cache must
# list the driver's libcuda.so.1 (prover/docs/build.md "The driver's library"). The NVIDIA container
# runtime usually registers it; if not, register the directory where the runtime mounted it. Never
# a cuda-compat directory: that library is not the driver's.
if ! /sbin/ldconfig -p | grep -qF 'libcuda.so.1 '; then
  for dir in /usr/lib/x86_64-linux-gnu /usr/local/nvidia/lib64 /usr/local/nvidia/lib /usr/lib64; do
    if [ -e "$dir/libcuda.so.1" ]; then
      echo "$dir" >/etc/ld.so.conf.d/zz-sekisho-nvidia-driver.conf
      /sbin/ldconfig
      echo "registered $dir/libcuda.so.1 with the loader"
      break
    fi
  done
  /sbin/ldconfig -p | grep -qF 'libcuda.so.1 ' ||
    echo "WARNING: no libcuda.so.1 found: the GPU or its driver is not visible here" >&2
fi

# Some runtimes (Hugging Face Jobs) mount the driver's tools in /usr/local/nvidia/bin and reach them
# only through root's PATH. The work account runs with a plain PATH, so link nvidia-smi where it looks.
smi=$(command -v nvidia-smi || true)
if [ -n "$smi" ] && [ ! -e /usr/bin/nvidia-smi ] && [ ! -e /usr/local/bin/nvidia-smi ]; then
  ln -s "$smi" /usr/local/bin/nvidia-smi
  echo "linked $smi into /usr/local/bin"
fi

if ! id "$user" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$user"
  echo "created user $user"
fi
home=$(getent passwd "$user" | cut -d: -f6)
if [ -f /root/.ssh/authorized_keys ] && [ ! -f "$home/.ssh/authorized_keys" ]; then
  install -d -m 700 -o "$user" -g "$user" "$home/.ssh"
  install -m 600 -o "$user" -g "$user" /root/.ssh/authorized_keys "$home/.ssh/authorized_keys"
  echo "copied root's authorized_keys to $user"
fi
chmod 755 "$home" # the work directory below must not be writable by others; 755 is fine
if [ -n "$work" ]; then
  [[ $work =~ ^/[A-Za-z0-9/._-]+$ ]] || {
    echo "WORK_DIR $work: an absolute path of A-Z a-z 0-9 / . _ - only (run.sh lines 386-391)" >&2
    exit 1
  }
  mkdir -p "$work"
  chown "$user:$user" "$work"
  chmod 755 "$work"
  echo "work directory $work belongs to $user"
fi
echo
echo "Next: copy the sekisho checkout (or scripts/gpu and the request directory) to $home, then"
echo "  su - $user    (or ssh as $user; in a container: runuser -u $user -- bash -l)"
echo "  tmux new -s sekisho"
echo "  bash sekisho/scripts/gpu/00_provision_check.sh"
