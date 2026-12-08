#!/usr/bin/env bash
# Checks every proof from 50_prove.sh with the pinned C++ verifier, then shows that altered inputs
# are rejected (M3 task 6; SPEC section 2.3 condition A on our own proofs). The call, per
# docs/verifying.md "Run the check":
#   cp_verify CONFIG_DIR IVK_DIR REQUEST TOKEN_FILE PROOF -id COMMITMENT_ID -j N
# with OUR request file (the one the pipeline built, not a copy from the prover's output), OUR token
# file (four zero bytes, because e < T), and the commitment ID that 30_fit_and_commit.sh checked
# against examples/maverick/expected.txt. Accept only exit 0 with the last line exactly YES, and a
# covered: line with our r and e (docs/verifying.md "When to accept", points 4 and 5).
# Each proof then meets six altered calls, each of which must end with exit 1 and a last line
# "NO: ...": one filler token changed in the domain separator (P + 2), one in the padding (T - 1),
# the verdict token swapped, the last prompt token changed, another commitment ID, and a token file
# holding 1. Upstream's own list of such cases: examples/rejected-proofs/altered_copies.tsv.
# CPU only; about 21 s a call on one thread (guide/performance.md), less with -j.
set -euo pipefail
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
need_linux
state_load
[ -n "${PROVE_DIR:-}" ] || die "no proofs recorded: run 50_prove.sh first"
VERIFIER=$FP/bin/cp_verify
[ -x "$VERIFIER" ] || die "no $VERIFIER"
tokens_json=$REQUESTS/tokens.json
[ -f "$tokens_json" ] || tokens_json=$REQUESTS/template.json
threads=$(nproc)
if [ "$threads" -gt 24 ]; then threads=24; fi

out=$PROVE_DIR/verify
rm -rf "$out"
mkdir -p "$out/altered"
printf '\0\0\0\0' >"$out/zero.y"
printf '\1\0\0\0' >"$out/one.y"
wrong_id=${COMMITMENT_ID:0:63}$(printf '%x' $(((16#${COMMITMENT_ID:63:1} + 1) % 16)))
printf 'name\tcheck\texpected\texit\tlast_line\tresult\n' >"$out/verify.tsv"
failures=0

# verify NAME CHECK EXPECT REQUEST TOKEN_FILE PROOF ID: one call; EXPECT is accept or reject.
verify() {
  local name=$1 check=$2 expect=$3 req=$4 y=$5 proof=$6 id=$7 log status last result
  log=$out/$name.$check.log
  set +e
  (
    ulimit -v 16777216
    timeout 900 "$VERIFIER" "$CONFIG_DIR" "$IVK_DIR" "$req" "$y" "$proof" -id "$id" -j "$threads"
  ) >"$log" 2>&1
  status=$?
  set -e
  last=$(grep -v '^[[:space:]]*$' "$log" | tail -1)
  if [ "$expect" = accept ]; then
    local r e
    read -r r e < <(python3 -I -c 'import struct, sys; d = open(sys.argv[1], "rb").read(); print(*struct.unpack("<2I", d[-8:]))' "$req")
    # covered: r=.. e=.. T=.. ... sh=8 ... policy=exact-match (docs/verifying.md line 296 and
    # "When to accept" point 5: our r and e, exact match, and sh = 8).
    local cov
    cov=$(grep -E '^covered: ' "$log" | tail -1)
    if [ "$status" -eq 0 ] && [ "$last" = YES ] && [[ $cov == "covered: r=$r e=$e "* ]] &&
      [[ $cov == *" sh=8 "* ]] && [[ $cov == *" policy=exact-match "* ]]; then result=pass; else result=FAIL; fi
  else
    if [ "$status" -eq 1 ] && [[ $last == NO:* ]]; then result=pass; else result=FAIL; fi
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$check" "$expect" "$status" "$last" "$result" >>"$out/verify.tsv"
  say "$result  $name $check: exit $status, last line '$last'"
  if [ "$result" != pass ]; then failures=$((failures + 1)); fi
}

mapfile -t proofs < <(find "$PROVE_DIR" -path '*/out/*.proof' -type f | sort)
[ "${#proofs[@]}" -gt 0 ] || die "no proof files below $PROVE_DIR"
for proof in "${proofs[@]}"; do
  name=$(basename "$proof" .proof)
  req=$REQUESTS/$name.req
  [ -f "$req" ] || die "no request $req for $proof"
  # The prover's token file must be four zero bytes for e < T (docs/service.md "The files").
  cmp -s "${proof%.proof}.y" "$out/zero.y" || die "${proof%.proof}.y is not four zero bytes"

  verify "$name" accept accept "$req" "$out/zero.y" "$proof" "$COMMITMENT_ID"
  python3 -I "$HERE/reqtool.py" mutate "$req" "$tokens_json" "$out/altered" >/dev/null
  for label in filler-domain filler-padding verdict-swapped prompt-token; do
    verify "$name" "$label" reject "$out/altered/$name.$label.req" "$out/zero.y" "$proof" "$COMMITMENT_ID"
  done
  verify "$name" wrong-id reject "$req" "$out/zero.y" "$proof" "$wrong_id"
  verify "$name" token-file-1 reject "$req" "$out/one.y" "$proof" "$COMMITMENT_ID"
done

column -t -s $'\t' "$out/verify.tsv" || cat "$out/verify.tsv"
state_set VERIFY_DIR "$out"
[ "$failures" -eq 0 ] || die "$failures checks did not give the expected result (see $out/verify.tsv). Checkpoint C7 in scripts/gpu/README.md"
say "done: every proof accepted, every altered input rejected. Next: 70_collect.sh"
