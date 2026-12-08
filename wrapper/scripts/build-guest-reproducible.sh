#!/usr/bin/env bash
# Build the aggregation guest reproducibly in SP1's linux/amd64 Docker image, both variants:
#   build/reproducible/sekisho-agg.elf                          production rules: its key goes into ZkVmVerifier
#   build/reproducible/sekisho-agg-TEST-allow-full-reply.elf    TEST ONLY: also accepts e = T
# Then print each ELF's sha256 and SP1 program key, and fail if they differ from the pins below
# (Deploy.s.sol PRODUCTION_PROGRAM_VKEY and TEST_AGG_PROGRAM_VKEY). A guest change gives new values: review it,
# then update the pins here and in Deploy.s.sol in the same change.
#
# --workspace-directory .. mounts all of wrapper/ in the container, because the guest uses ../core.
# The image is ghcr.io/succinctlabs/sp1:v6.10.0; the script checks its digest before building.
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$WRAPPER_ROOT"

IMAGE=ghcr.io/succinctlabs/sp1:v6.10.0
IMAGE_DIGEST=sha256:9363a70004271de441e863612c7aefbbc5c36f371f111cd8abb1672fa5ea99f1
PROD_SHA256=83e8e9235f472079fd2f7443443bda822c98112f611d41e3c3b4c3be2376021b
PROD_VKEY=0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a
TEST_SHA256=a66aa2386f95786357fd05f764c2a3dac5a0313cdf58f7d15a254cfcd30e1c7e
TEST_VKEY=0x0001f39f580c9354932370692637ee115600ddaaf4ccf702914214635b04eff3

docker pull --platform linux/amd64 "$IMAGE" >/dev/null
have=$(docker image inspect "$IMAGE" --format '{{join .RepoDigests " "}}')
[[ " $have " == *"@$IMAGE_DIGEST "* ]] || { echo "image digest is not $IMAGE_DIGEST: $have" >&2; exit 1; }

OUT=build/reproducible
mkdir -p "$OUT"
cargo +1.99.1 build --release --locked -p sekisho-wrap

build() { # FEATURES ELF_NAME
  local tmp
  tmp=$(mktemp -d)
  (cd guest && rm -rf target/elf-compilation/docker &&
    cargo +1.99.1 prove build --docker --tag v6.10.0 --locked --workspace-directory .. \
      ${1:+--features "$1"} --output-directory "$tmp")
  cp "$tmp/sekisho-agg" "$OUT/$2"
  rm -rf "$tmp"
}

check() { # ELF WANT_SHA256 WANT_VKEY
  local sha vk
  sha=$(shasum -a 256 "$1" | cut -d' ' -f1)
  vk=$(target/release/sekisho-wrap vk "$1" | sed -n 's/.*"vk_bytes32":"\(0x[0-9a-f]*\)".*/\1/p')
  echo "$1 sha256 $sha program key $vk"
  [ "$sha" = "$2" ] || { echo "sha256 differs from the pin $2" >&2; return 1; }
  [ "$vk" = "$3" ] || { echo "program key differs from the pin $3" >&2; return 1; }
}

build "" sekisho-agg.elf
build allow-full-reply sekisho-agg-TEST-allow-full-reply.elf
check "$OUT/sekisho-agg.elf" "$PROD_SHA256" "$PROD_VKEY"
check "$OUT/sekisho-agg-TEST-allow-full-reply.elf" "$TEST_SHA256" "$TEST_VKEY"
echo "reproducible build matches the pins"
