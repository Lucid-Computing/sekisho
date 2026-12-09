#!/usr/bin/env bash
# Council action on a demo stack (MILESTONES M6): cancel withdrawals, so their funds stay in the bridge.
#
# Usage:
#   TESTNET_RPC_URL=http://127.0.0.1:<port> scripts/council-cancel.sh D1|D2 ID... [--broadcast]   # Anvil fork rehearsal
#   TESTNET_RPC_URL=sepolia                 scripts/council-cancel.sh D1|D2 ID... [--broadcast]   # Sepolia
#
# Without --broadcast it only reports what it would do. On Sepolia, --broadcast also needs
# TESTNET_OWNER_APPROVED=council-<name> (the owner's approval). The council key and address come from .env
# (SEPOLIA_COUNCIL_PRIVATE_KEY, SEPOLIA_COUNCIL_ADDRESS); the deployer key funds the council when it holds less than
# 0.002 ETH. On a fork it impersonates both accounts and signs nothing. Each withdrawal must be Pending or Locked;
# one already Cancelled is skipped. Transactions are appended to deployments/<prefix>-<name>.txs.json.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"
NAME="${1:-}"
shift || true
die() { echo "council $NAME: $*" >&2; exit 1; }
say() { echo "council $NAME: $*"; }
[[ "$NAME" == D1 || "$NAME" == D2 ]] || die "usage: scripts/council-cancel.sh D1|D2 ID... [--broadcast]"
BROADCAST=0
IDS=()
for a in "$@"; do
  case "$a" in
    --broadcast) BROADCAST=1 ;;
    *) [[ "$a" =~ ^[1-9][0-9]*$ ]] || die "not a withdrawal id: $a"; IDS+=("$a") ;;
  esac
done
((${#IDS[@]})) || die "give at least one withdrawal id"
for v in CAST_ASYNC ETH_GAS_LIMIT ETH_GAS_PRICE ETH_PRIORITY_GAS_PRICE ETH_FROM ETH_RPC_URL; do
  [[ -z "${!v:-}" ]] || die "unset $v first: it would change what cast sends"
done

envv() { # read one value from .env without sourcing it
  [[ -f "$ROOT/.env" ]] || die "no .env"
  sed -n "s/^$1=//p" "$ROOT/.env" | tail -1 | sed -E "s/^['\"]//; s/['\"]\$//"
}
c() { # cast, with the key and URLs redacted from any error
  local out
  if ! out="$(cast "$@" 2>&1)"; then
    sed -E 's#0x[0-9a-fA-F]{64}#<hex64>#g; s#[a-z]+://[^ "]+#<url>#g' <<<"$out" >&2
    return 1
  fi
  printf '%s\n' "$out"
}

TARGET="${TESTNET_RPC_URL:-}"
[[ -n "$TARGET" ]] || die "set TESTNET_RPC_URL: sepolia, or the URL of an Anvil fork of Sepolia"
if [[ "$TARGET" == sepolia ]]; then
  ETH_RPC_URL="$(envv SEPOLIA_RPC_URL)"
  export ETH_RPC_URL
  PREFIX=sepolia
else
  export ETH_RPC_URL="$TARGET"
  PREFIX=fork
fi
[[ "$(c chain-id)" == 11155111 ]] || die "the target is not Sepolia or a fork of it"
FORK=0
[[ "$(c client)" == anvil* ]] && FORK=1
[[ "$PREFIX" == sepolia && "$FORK" == 0 ]] || [[ "$PREFIX" == fork && "$FORK" == 1 ]] || die "TESTNET_RPC_URL=sepolia must reach Sepolia, and any other URL an Anvil fork"
if [[ "$PREFIX" == sepolia && "$BROADCAST" == 1 && "${TESTNET_OWNER_APPROVED:-}" != "council-$NAME" ]]; then
  die "sending on Sepolia needs the owner's approval: set TESTNET_OWNER_APPROVED=council-$NAME"
fi

DEPLOY_JSON="$ROOT/deployments/sepolia-$NAME.json"
TXLOG="$ROOT/deployments/$PREFIX-$NAME.txs.json"
[[ -f "$DEPLOY_JSON" ]] || die "no $DEPLOY_JSON"
GATE="$(jq -r .gate "$DEPLOY_JSON")"
COUNCIL="$(envv SEPOLIA_COUNCIL_ADDRESS)"
DEPLOYER="$(envv SEPOLIA_DEPLOYER_ADDRESS)"
# Read each value into a variable before comparing: a failed read inside [[ ]] would not stop the script.
[[ "$GATE" =~ ^0x[0-9a-fA-F]{40}$ && "$COUNCIL" =~ ^0x[0-9a-fA-F]{40}$ && "$DEPLOYER" =~ ^0x[0-9a-fA-F]{40}$ ]] ||
  die "missing gate, SEPOLIA_COUNCIL_ADDRESS or SEPOLIA_DEPLOYER_ADDRESS"
onchain="$(c call "$GATE" "council()(address)")"
[[ "$(tr 'A-F' 'a-f' <<<"$onchain")" == "$(tr 'A-F' 'a-f' <<<"$COUNCIL")" ]] || die "the gate's council is not SEPOLIA_COUNCIL_ADDRESS"
if [[ "$FORK" == 1 ]]; then
  CSIGN=(--unlocked --from "$COUNCIL")
  DSIGN=(--unlocked --from "$DEPLOYER")
else
  CPK="$(envv SEPOLIA_COUNCIL_PRIVATE_KEY)"
  DPK="$(envv SEPOLIA_DEPLOYER_PRIVATE_KEY)"
  ca="$(c wallet address "$CPK")"
  da="$(c wallet address "$DPK")"
  [[ "$(tr 'A-F' 'a-f' <<<"$ca")" == "$(tr 'A-F' 'a-f' <<<"$COUNCIL")" ]] || die "the council key does not match SEPOLIA_COUNCIL_ADDRESS"
  [[ "$(tr 'A-F' 'a-f' <<<"$da")" == "$(tr 'A-F' 'a-f' <<<"$DEPLOYER")" ]] || die "the deployer key does not match SEPOLIA_DEPLOYER_ADDRESS"
  CSIGN=(--private-key "$CPK")
  DSIGN=(--private-key "$DPK")
fi
FEES=(--priority-gas-price 0.1gwei --gas-price 1gwei)

idle() { # die while the account has a transaction in flight
  local latest pending
  latest="$(c nonce "$1" --block latest)"
  pending="$(c nonce "$1" --block pending)"
  [[ -n "$latest" && "$latest" == "$pending" ]] || die "$1 has a transaction in flight; wait for it"
}
# Gas limit: the node's estimate plus 20 %. Sepolia runs the Amsterdam fork, where new state costs more: a transfer
# to an empty account takes about 207k gas there (cast estimate, 2026-12-09). Anvil 1.8.6 estimates 21000 for it and
# the transfer then fails on the fork, so a fork run never goes below 300k.
send() { # step from to args...
  local step="$1" from="$2" to="$3" r h b g est sign
  shift 3
  if [[ "$from" == "$DEPLOYER" ]]; then sign=("${DSIGN[@]}"); else sign=("${CSIGN[@]}"); fi
  idle "$from"
  est="$(c estimate "$to" "$@" --from "$from" | awk '{print $1}')"
  [[ "$est" =~ ^[0-9]+$ ]] || die "$step: no gas estimate"
  est=$((est * 12 / 10))
  [[ "$FORK" == 0 || "$est" -ge 300000 ]] || est=300000
  if ! r="$(c send "$to" "$@" "${sign[@]}" "${FEES[@]}" --gas-limit "$est" --json --timeout 300)"; then
    die "$step: the send failed; check $from's pending transactions before retrying"
  fi
  h="$(jq -r .transactionHash <<<"$r")"
  b="$(cast to-dec "$(jq -r .blockNumber <<<"$r")")"
  g="$(cast to-dec "$(jq -r .gasUsed <<<"$r")")"
  # Record the transaction first, even if it reverted: it was mined and spent gas.
  [[ -f "$TXLOG" ]] || echo '[]' >"$TXLOG"
  if ! jq --arg s "$step" --arg h "$h" --argjson b "$b" --argjson g "$g" '. + [{step: $s, tx: $h, block: $b, gasUsed: $g}]' \
    "$TXLOG" >"$TXLOG.tmp"; then
    rm -f "$TXLOG.tmp"
    die "$step: could not write $TXLOG (tx $h)"
  fi
  mv "$TXLOG.tmp" "$TXLOG"
  [[ "$(jq -r .status <<<"$r")" == 0x1 ]] || die "$step reverted: $h"
  say "$step: $h (block $b, gas $g)"
}

STATUS=(None Pending Released Locked Cancelled)
TODO=()
for id in "${IDS[@]}"; do
  s="$(c call "$GATE" "statusOf(uint256)(uint8)" "$id")"
  [[ "$s" =~ ^[0-9]+$ ]] || die "could not read the status of withdrawal $id"
  case "$s" in
    1 | 3) TODO+=("$id"); say "withdrawal $id is ${STATUS[$s]}: to cancel" ;;
    4) say "withdrawal $id is already Cancelled" ;;
    *) die "withdrawal $id is ${STATUS[$s]:-unknown}: the council can only cancel a Pending or Locked withdrawal" ;;
  esac
done
((${#TODO[@]})) || { say "nothing to do"; exit 0; }
BAL="$(c balance "$COUNCIL")"
[[ "$BAL" =~ ^[0-9]+$ ]] || die "could not read the council's balance"
say "council $COUNCIL holds $(cast from-wei "$BAL") ETH"
if [[ "$BROADCAST" == 0 ]]; then
  say "dry run: nothing sent. Rerun with --broadcast."
  exit 0
fi
[[ "$FORK" == 0 ]] || c rpc anvil_impersonateAccount "$COUNCIL" >/dev/null
if python3 -I -c "import sys; sys.exit(0 if int(sys.argv[1]) < 2*10**15 else 1)" "$BAL"; then
  [[ "$FORK" == 0 ]] || c rpc anvil_impersonateAccount "$DEPLOYER" >/dev/null
  send "fund council" "$DEPLOYER" "$COUNCIL" --value 0.005ether
fi
for id in "${TODO[@]}"; do
  send "council cancel $id" "$COUNCIL" "$GATE" "cancel(uint256)" "$id"
  s="$(c call "$GATE" "statusOf(uint256)(uint8)" "$id")"
  [[ "$s" == 4 ]] || die "withdrawal $id is not Cancelled after the send"
done
say "done: withdrawals ${TODO[*]} cancelled; their funds stay in the bridge. Transactions in deployments/$PREFIX-$NAME.txs.json"
