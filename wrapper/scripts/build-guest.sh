#!/usr/bin/env bash
# Build the aggregation guest for SP1 (riscv64im-succinct-zkvm-elf), twice:
#   build/sekisho-agg.elf                          production rules (e < T required)
#   build/sekisho-agg-TEST-allow-full-reply.elf    TEST ONLY: also accepts e = T (the stored upstream examples)
# These builds run on the local machine (macOS here). They serve execute-mode tests. The ELF whose key goes
# into ZkVmVerifier is built reproducibly in linux/amd64 by build-guest-reproducible.sh.
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$WRAPPER_ROOT/guest"
ELF=target/elf-compilation/riscv64im-succinct-zkvm-elf/release/sekisho-agg
mkdir -p ../build
cargo +1.99.1 prove build --locked
cp "$ELF" ../build/sekisho-agg.elf
cargo +1.99.1 prove build --locked --features allow-full-reply
cp "$ELF" ../build/sekisho-agg-TEST-allow-full-reply.elf
if cmp -s ../build/sekisho-agg.elf ../build/sekisho-agg-TEST-allow-full-reply.elf; then
  echo "the two guest builds are identical: the feature did not apply" >&2; exit 1
fi
shasum -a 256 ../build/*.elf
