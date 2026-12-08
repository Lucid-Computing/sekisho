# Source this file. Paths for the wrapper's build and tests; each can be set in the environment.
#   SEKISHO_DEPS        folder with the pinned third-party checkouts (default: ../sekisho-deps next to the repo)
#   SEKISHO_FLASHPROVE  FlashProve at 9e2bdd8ff5bf9c62f18263d7dac189b0400b260c (its examples/ are the test cases)
#   SEKISHO_CPV_ELF     ethorhil's stage guest elf/cpv.elf at 0cdfcc3; the host checks its sha256
#   PROTOC              protoc 31.1, needed by sp1-sdk's build (a Homebrew protoc with missing dylibs fails)
WRAPPER_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$WRAPPER_ROOT/.." && pwd)"
export SEKISHO_DEPS="${SEKISHO_DEPS:-$(cd "$REPO_ROOT/.." && pwd)/sekisho-deps}"
export SEKISHO_FLASHPROVE="${SEKISHO_FLASHPROVE:-$SEKISHO_DEPS/flashprove}"
export SEKISHO_CPV_ELF="${SEKISHO_CPV_ELF:-$SEKISHO_DEPS/sp1/flashprove-sp1-ethereum/elf/cpv.elf}"
if [ -z "${PROTOC:-}" ] && [ -x "$SEKISHO_DEPS/sp1/flashprove-sp1-ethereum/.cache/protoc/bin/protoc" ]; then
  export PROTOC="$SEKISHO_DEPS/sp1/flashprove-sp1-ethereum/.cache/protoc/bin/protoc"
fi
export PATH="$HOME/.sp1/bin:$HOME/.cargo/bin:$PATH"
export RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-4}"
