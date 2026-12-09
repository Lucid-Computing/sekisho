#!/usr/bin/env bash
# Verify the Sepolia demo contracts on Sourcify (MILESTONES M6 task 2). Sourcify needs no API key.
#
# Usage: scripts/verify-sepolia.sh D1|D2
#
# It reads the addresses from deployments/sepolia-<name>.json and the init code of each create from the plan
# scripts/testnet.sh kept (deployments/sepolia-<name>.plan.json, kept in git). For each contract it checks that the
# compiled creation code is the start of the planned init code, takes the rest as the constructor arguments and
# submits the source. Contracts already verified are reported as such by Sourcify.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"
NAME="${1:-}"
[[ "$NAME" == D1 || "$NAME" == D2 ]] || { echo "usage: scripts/verify-sepolia.sh D1|D2" >&2; exit 2; }
die() { echo "verify $NAME: $*" >&2; exit 1; }

DEPLOY="$ROOT/deployments/sepolia-$NAME.json"
PLAN="$ROOT/deployments/sepolia-$NAME.plan.json"
[[ -f "$DEPLOY" && -f "$PLAN" ]] || die "needs $DEPLOY and $PLAN (from scripts/testnet.sh)"
LABEL="sepolia-$NAME-v1"
FACTORY=0x5823c46902a8cf8867cd2d9a77c13ffa018ea869
cd "$ROOT/contracts"
forge build >/dev/null 2>&1 || die "forge build failed"

# name in the stack, deployment JSON key, source:contract, artifact
TARGETS=(
  "weth weth src/test/MockToken.sol:MockToken out/MockToken.sol/MockToken.json"
  "usdc usdc src/test/MockToken.sol:MockToken out/MockToken.sol/MockToken.json"
  "codec codec src/gate/PromptCodec.sol:PromptCodec out/PromptCodec.sol/PromptCodec.json"
  "sp1-verifier sp1Verifier lib/sp1-contracts/contracts/src/v6.1.0/SP1VerifierGroth16.sol:SP1Verifier out/v6.1.0/SP1VerifierGroth16.sol/SP1Verifier.json"
  "verifier verifier src/verifier/ZkVmVerifier.sol:ZkVmVerifier out/ZkVmVerifier.sol/ZkVmVerifier.json"
  "config config src/gate/SekishoConfig.sol:SekishoConfig out/SekishoConfig.sol/SekishoConfig.json"
  "bridge bridge src/bridge/MockRollupBridge.sol:MockRollupBridge out/MockRollupBridge.sol/MockRollupBridge.json"
  "gate gate src/gate/SekishoGate.sol:SekishoGate out/SekishoGate.sol/SekishoGate.json"
)

verify() { # address source:contract [constructor args]
  local args=()
  [[ -z "${3:-}" || "$3" == 0x ]] || args=(--constructor-args "$3")
  echo "== $1 $2"
  local out
  out="$(forge verify-contract "$1" "$2" --chain sepolia --verifier sourcify ${args[@]+"${args[@]}"} --watch 2>&1)" ||
    { printf '%s\n' "$out" >&2; die "$1 ($2): forge verify-contract failed"; }
  grep -E "Status|already verified" <<<"$out" || printf '%s\n' "$out"
}

# The factory, once for both stacks: created through the CREATE2 proxy with no constructor arguments.
if jq -e '.transactions[0].transaction.to | ascii_downcase == "0x4e59b44847b379578588920ca78fbf26c0b4956c"' "$PLAN" >/dev/null; then
  verify "$FACTORY" src/deploy/Create3Factory.sol:Create3Factory
fi

n="$(jq '.transactions | length' "$PLAN")"
for t in "${TARGETS[@]}"; do
  read -r stack key src art <<<"$t"
  addr="$(jq -r ".$key" "$DEPLOY")"
  salt="$(cast keccak "sekisho/$LABEL/$stack")"
  init=""
  for k in $(seq 0 $((n - 1))); do
    data="$(jq -r ".transactions[$k].transaction.input" "$PLAN")"
    if [[ "${data:0:10}" == 0xcdcb760a && "0x${data:10:64}" == "$salt" ]]; then
      init="$(cast calldata-decode "deploy(bytes32,bytes)" "$data" | tail -1)"
      break
    fi
  done
  [[ -n "$init" ]] || die "no planned create for $stack"
  code="$(jq -r .bytecode.object "$art")"
  [[ "$init" == "$code"* ]] || die "$stack: the compiled creation code is not the start of the planned init code"
  verify "$addr" "$src" "0x${init:${#code}}"
done
