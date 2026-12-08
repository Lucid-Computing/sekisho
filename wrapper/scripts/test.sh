#!/usr/bin/env bash
# The wrapper's tests, in one command (make wrapper). See wrapper/README.md, "Tests".
#   1. rustfmt, then native unit tests of the checks and the claim (cargo test);
#   2. build the host and both guest ELFs;
#   3. sekisho-wrap selftest: SP1 execute mode on FlashProve's small example, tampered inputs and the
#      synthetic e < T calls, with claim.py as the cross-check. Stage runs are cached in wrapper/work/cache.
# Extra arguments go to selftest (e.g. --full-size, about 37 minutes more).
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$WRAPPER_ROOT"
for v in SEKISHO_FLASHPROVE SEKISHO_CPV_ELF; do
  [ -e "${!v}" ] || { echo "$v=${!v} does not exist (see wrapper/scripts/env.sh)" >&2; exit 1; }
done
cargo +1.99.1 fmt --all --check
cargo +1.99.1 fmt --manifest-path guest/Cargo.toml --check
cargo +1.99.1 test --release --locked
cargo +1.99.1 build --release --locked -p sekisho-wrap
scripts/build-guest.sh
target/release/sekisho-wrap selftest --flashprove "$SEKISHO_FLASHPROVE" --cpv-elf "$SEKISHO_CPV_ELF" \
  --agg-elf build/sekisho-agg.elf --agg-test-elf build/sekisho-agg-TEST-allow-full-reply.elf \
  --work work --pipeline "$REPO_ROOT/pipeline" "$@"
