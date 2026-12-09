#!/usr/bin/env bash
# Deploy and run one Sepolia demo scenario (MILESTONES M6 task 2). One stack per scenario, through Deploy.s.sol's
# CREATE3 path (CREATE3_LABEL=sepolia-<name>-v1) from the deployer the Sepolia fixtures pin, with ZkVmVerifier,
# the production program key, FlashProve's Maverick commitment ID and the M3 config hash. Then it makes the
# fixture's deposits, queues the fixture's withdrawals and submits the wrapped proof of the primary withdrawal
# (fixtures/wrapped/sepolia-<name>.wrapped.json, from release m4-sepolia-2026-12-08).
#
# Usage:
#   TESTNET_RPC_URL=http://127.0.0.1:<port> scripts/testnet.sh D1|D2 [--broadcast]     rehearsal on an Anvil fork
#   TESTNET_RPC_URL=sepolia scripts/testnet.sh D1|D2 [--broadcast]                     Sepolia (URL from .env)
#
# Without --broadcast it runs the read-only preflight and plans the deployment, and sends nothing.
# On Sepolia, --broadcast also needs TESTNET_OWNER_APPROVED=sepolia-<name>-v1 (AGENTS.md: a testnet deployment
# needs the owner's approval). On a fork it needs no approval and never signs with the real key: it impersonates
# the deployer (anvil_impersonateAccount), so no rehearsal transaction could be replayed on Sepolia.
#
# What protects the run:
# - Preflight: chain id 11155111; the key's address is the fixture's deployer; the council is a dedicated account;
#   the wrapped proof has the production key and a 356-byte v6.1.0 Groth16 proof, and its claim digest is the one
#   the fixture's request hash, the commitment ID and the config hash give.
# - Deploy.s.sol plans the deployment by simulating it on the target chain, with every check it has outside Anvil.
#   cast sends each planned create with the node's own estimate plus 20 %: since Amsterdam, Sepolia charges about
#   1,550 gas a byte of code (cast estimate, 2026-12-09), which forge's local simulation does not model.
# - Before any deposit it checks the deployed stack: addresses, timers, cap, council, epoch 0, the verifier's key
#   and SP1 verifier, and that the deployed verifier accepts the wrapped proof (eth_call) and refuses another claim.
# - Every send takes the nonce read before the state it acts on, and the script stops while a deployer
#   transaction is in flight, so a rerun cannot send the same step twice.
# - The features count the current clock hour: it refuses to start queueing with less than TESTNET_MIN_HOUR_LEFT
#   seconds (default 1200) left in the hour, and before each later queue it checks that the hour is still the
#   hour of withdrawal 1.
# - After each queue it checks both stored request hashes against the fixture. Before the verdict it checks the
#   GRACE deadline and claimDigestOf against the wrapped proof's public values. It stops at the first difference.
# - It resumes: each step reads the chain first and skips what is done. The deployment plan is kept in
#   deployments/<prefix>-<name>.plan.json (git-ignored) so a deployment that stopped half way can finish.
#
# Environment: SEPOLIA_RPC_URL, SEPOLIA_DEPLOYER_PRIVATE_KEY and SEPOLIA_COUNCIL_ADDRESS from .env (the URL and the
# key are never printed). Optional:
#   TESTNET_PREFIX         prefix of the files under deployments/: sepolia on Sepolia (fixed), fork* on a fork
#                          (default fork)
#   TESTNET_MIN_HOUR_LEFT  seconds, at least 600 (default 1200)
#
# Writes deployments/<prefix>-<name>.json (Deploy.s.sol's addresses) and deployments/<prefix>-<name>.txs.json
# (every transaction: step, hash, block, gas used).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"

NAME="${1:-}"
[[ "$NAME" == D1 || "$NAME" == D2 ]] || { echo "usage: scripts/testnet.sh D1|D2 [--broadcast]" >&2; exit 2; }
BROADCAST=0
if [[ "${2:-}" == --broadcast ]]; then BROADCAST=1; elif [[ -n "${2:-}" ]]; then echo "unknown flag $2" >&2; exit 2; fi

die() { echo "testnet $NAME: $*" >&2; exit 1; }
say() { echo "testnet $NAME: $*"; }
# Hide URLs (the Sepolia one carries an API key) in anything a tool prints.
redact() { sed -E 's#[A-Za-z][A-Za-z0-9+.-]*://[^ "'"'"']+#<rpc>#g'; }

for tool in forge cast jq python3; do command -v "$tool" >/dev/null || die "$tool not found"; done
# Variables cast would honour and that change what a send does (no receipt, fixed gas, another sender).
for v in CAST_ASYNC ETH_GAS_LIMIT ETH_GAS_PRICE ETH_PRIORITY_GAS_PRICE ETH_BLOB_GAS_PRICE ETH_FROM ETH_TIMEOUT \
  CHAIN ETH_KEYSTORE ETH_KEYSTORE_ACCOUNT ETH_PASSWORD; do
  [[ -z "${!v:-}" ]] || die "unset $v first: cast would use it"
done

envv() { sed -n "s/^$1=//p" "$ROOT/.env" | tail -1 | tr -d '"'"'"' \r'; }
[[ -f "$ROOT/.env" ]] || die "no .env"
PK="$(envv SEPOLIA_DEPLOYER_PRIVATE_KEY)"
[[ -n "$PK" ]] || die "SEPOLIA_DEPLOYER_PRIVATE_KEY missing from .env"

# ---------------------------------------------------------------- target

[[ -n "${TESTNET_RPC_URL:-}" ]] || die "set TESTNET_RPC_URL: 'sepolia' (the URL in .env) or the URL of an Anvil fork"
if [[ "$TESTNET_RPC_URL" == sepolia ]]; then
  FORK=0
  ETH_RPC_URL="$(envv SEPOLIA_RPC_URL)"
  export ETH_RPC_URL
  [[ -n "$ETH_RPC_URL" ]] || die "SEPOLIA_RPC_URL missing from .env"
  [[ -z "${TESTNET_PREFIX:-}" || "$TESTNET_PREFIX" == sepolia ]] || die "on Sepolia the prefix is sepolia"
  PREFIX=sepolia
else
  FORK=1
  export ETH_RPC_URL="$TESTNET_RPC_URL"
  PREFIX="${TESTNET_PREFIX:-fork}"
  [[ "$PREFIX" =~ ^fork[A-Za-z0-9._-]*$ ]] || die "on a fork TESTNET_PREFIX must start with fork"
fi

c() {
  local out
  if ! out="$(cast "$@" 2>&1)"; then
    out="${out//${PK#0x}/<key>}"
    printf '%s\n' "$out" | redact >&2
    die "cast $1 failed"
  fi
  printf '%s' "$out"
}

CLIENT="$(c client)"
if [[ "$FORK" == 1 ]]; then
  [[ "$CLIENT" == anvil* ]] || die "TESTNET_RPC_URL is not an Anvil node; use TESTNET_RPC_URL=sepolia for Sepolia"
else
  # The real key signs here: refuse a local node behind SEPOLIA_RPC_URL, whose signed transactions could be replayed.
  [[ "$CLIENT" != anvil* ]] || die "SEPOLIA_RPC_URL in .env reaches an Anvil node; rehearse with TESTNET_RPC_URL=<fork URL>"
fi

SEPOLIA_CHAIN_ID=11155111
PROGRAM_VKEY=0x0018dc82fc9c39b2670d1b0af642f7c0e07a6ce1b2a7319fcf7f7a654ef8fd3a # Deploy.PRODUCTION_PROGRAM_VKEY
MODEL_ID=0xc7982f8a090b5e47c2f04e3b10bda65600d53322480cdd8f3ded328529271f46     # docs/COMMITMENT.md
CONFIG_HASH=0x11892b6a01455f55b89df1d5bf327d7560faca10530fbbb393b6841332f24224  # docs/COMMITMENT.md
SP1_VERIFIER_HASH=0x4388a21c687fdd5f218d7e3d13190cac4c5355818d3605fd5fb811df468ee696 # Deploy.SP1_V610_GROTH16_VERIFIER_HASH
GRACE=3600 LOCK=604800 FAST_CAP_BPS=500 # Deploy.s.sol's defaults, as RealWrapSepolia.t.sol deploys them
# Queues and the verdict must land promptly: a tip far above Sepolia's usual few wei, and a fee cap that allows it.
FAST_FEES=(--priority-gas-price 0.1gwei --gas-price 1gwei)
MIN_HOUR_LEFT="${TESTNET_MIN_HOUR_LEFT:-1200}"
[[ "$MIN_HOUR_LEFT" =~ ^[0-9]+$ ]] && ((MIN_HOUR_LEFT >= 600)) || die "TESTNET_MIN_HOUR_LEFT must be whole seconds, at least 600"

FIX="$ROOT/fixtures/scenarios/sepolia/$NAME.json"
WRAP="$ROOT/fixtures/wrapped/sepolia-$NAME.wrapped.json"
DEPLOY_JSON="$ROOT/deployments/$PREFIX-$NAME.json"
TXLOG="$ROOT/deployments/$PREFIX-$NAME.txs.json"
PLAN="$ROOT/deployments/$PREFIX-$NAME.plan.json"
PENDING="$ROOT/deployments/$PREFIX-$NAME.pending.json"
[[ -f "$FIX" ]] || die "no fixture $FIX"
[[ -f "$WRAP" ]] || die "no wrapped proof $WRAP (download it from release m4-sepolia-2026-12-08)"

LOCKDIR="$ROOT/deployments/.testnet-$PREFIX-$NAME.lock"
mkdir "$LOCKDIR" 2>/dev/null || die "another run holds $LOCKDIR (remove it if no run is going)"
trap 'rmdir "$LOCKDIR" 2>/dev/null || true' EXIT

fx() { jq -r "$1" "$FIX"; }
lower() { tr '[:upper:]' '[:lower:]'; }
eq() { [[ "$(printf '%s' "$1" | lower)" == "$(printf '%s' "$2" | lower)" ]]; }
# Token amounts pass 2^63, so compare them as decimal strings, not with bash arithmetic.
less() { python3 -I -c 'import sys; sys.exit(0 if int(sys.argv[1]) < int(sys.argv[2]) else 1)' "$1" "$2"; }
num() { c to-dec "$1"; }
# Fail closed: a failed read stops the script instead of reading as "code exists".
has_code() {
  local s
  s="$(c codesize "$1")"
  [[ "$s" =~ ^[0-9]+$ ]] || die "bad codesize $s for $1"
  [[ "$s" != 0 ]]
}
call() { c call "$@"; }
# Word k (from 0) of the raw return data of a call returning a static struct.
word() { local raw="$1" k="$2"; printf '0x%s' "${raw:$((2 + 64 * k)):64}"; }
now() { c block latest --field timestamp; }

# ---------------------------------------------------------------- preflight (read only)

[[ "$(c chain-id)" == "$SEPOLIA_CHAIN_ID" ]] || die "the RPC is not chain $SEPOLIA_CHAIN_ID"
DEPLOYER="$(cast wallet address --private-key "$PK" 2>/dev/null)" || die "SEPOLIA_DEPLOYER_PRIVATE_KEY is not a valid key"
eq "$DEPLOYER" "$(fx .domain.deployer)" || die "the key's address is not the fixture's deployer"

SHELL_COUNCIL="${COUNCIL:-}"
COUNCIL="$(envv SEPOLIA_COUNCIL_ADDRESS)"
[[ -z "$SHELL_COUNCIL" ]] || eq "$SHELL_COUNCIL" "$COUNCIL" || die "COUNCIL in the shell differs from SEPOLIA_COUNCIL_ADDRESS in .env"
[[ "$COUNCIL" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "SEPOLIA_COUNCIL_ADDRESS missing from .env"
for a in "$DEPLOYER" 0x0000000000000000000000000000000000000000 \
  0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
  0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC 0x90F79bf6EB2c4f870365E785982E1f101E93b906 \
  0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc \
  0x976EA74026E726554dB657fA54763abd0C3a0aa9 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955 \
  0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720; do
  eq "$COUNCIL" "$a" && die "the council must be a dedicated account, not $a"
done

LABEL="$(fx .domain.create3_label)"
[[ "$LABEL" == "sepolia-$NAME-v1" ]] || die "unexpected label $LABEL"
GATE="$(fx .domain.gate)"
FACTORY="$(fx .domain.create3_factory)"
PRIMARY="$(fx .primary_withdrawal_id)"
VERDICT="$(fx ".withdrawals[] | select(.id == $PRIMARY) | .expected_verdict")"
case "$VERDICT" in CLEAN) KIND=1 WANT_STATUS=2 ;; SUSPICIOUS) KIND=2 WANT_STATUS=3 ;; *) die "bad verdict $VERDICT" ;; esac
REQ_HASH="$(fx ".withdrawals[] | select(.id == $PRIMARY) | .request_hash.$VERDICT")"

eq "$(jq -r .program_vkey "$WRAP")" "$PROGRAM_VKEY" || die "the wrapped proof is not for the production key"
PROOF="$(jq -r .proof "$WRAP")"
PUBLIC="$(jq -r .public_values "$WRAP")"
[[ "${PROOF:0:10}" == "${SP1_VERIFIER_HASH:0:10}" && ${#PROOF} -eq $((2 + 2 * 356)) ]] || die "the proof is not 356 bytes of v6.1.0 Groth16"
# SPEC § 2.6 and SekishoGate._claimDigest: keccak256(abi.encode(CLAIM_TAG, modelId, configHash, requestHash, policy)).
TAG="$(c keccak "sekisho.claim.v1")"
WANT_DIGEST="$(c keccak "$(c abi-encode "f(bytes32,bytes32,bytes32,bytes32,uint8)" "$TAG" "$MODEL_ID" "$CONFIG_HASH" "$REQ_HASH" 1)")"
eq "$PUBLIC" "$WANT_DIGEST" || die "the wrapped proof's claim is not the fixture's request under the Maverick commitment"

if [[ "$FORK" == 1 ]]; then TARGET="Anvil fork of Sepolia ($CLIENT)"; else TARGET="SEPOLIA ($CLIENT)"; fi
say "target: $TARGET"
say "preflight passed: deployer $DEPLOYER, council $COUNCIL, gate $GATE, withdrawal $PRIMARY $VERDICT, claim $WANT_DIGEST"
say "deployer balance $(c balance "$DEPLOYER" -e) ETH, nonce $(c nonce "$DEPLOYER"), base fee $(c base-fee) wei"

if [[ "$BROADCAST" == 1 && "$FORK" == 0 && "${TESTNET_OWNER_APPROVED:-}" != "$LABEL" ]]; then
  die "--broadcast on Sepolia needs TESTNET_OWNER_APPROVED=$LABEL (the owner's approval for this deployment)"
fi

# ---------------------------------------------------------------- sending

if [[ "$FORK" == 1 ]]; then
  SIGN=(--unlocked --from "$DEPLOYER")
  [[ "$BROADCAST" == 0 ]] || c rpc anvil_impersonateAccount "$DEPLOYER" >/dev/null
else
  SIGN=(--private-key "$PK")
fi

# Stop while a deployer transaction is in flight, then take the nonce the next send will use. Call it before
# reading the state a send depends on: if a stale transaction lands in between, the send fails on its nonce.
snap() {
  local latest pending
  latest="$(c nonce "$DEPLOYER" --block latest)"
  pending="$(c nonce "$DEPLOYER" --block pending)"
  [[ "$latest" == "$pending" ]] || die "a deployer transaction is in flight (nonces $latest to $((pending - 1))): wait until it is mined or dropped, then rerun"
  NONCE="$latest"
}

log_tx() { # step hash block gas
  [[ -f "$TXLOG" ]] || echo '[]' >"$TXLOG"
  if ! jq --arg s "$1" --arg h "$2" --argjson b "$3" --argjson g "$4" \
    '. + [{step: $s, tx: $h, block: $b, gasUsed: $g}]' "$TXLOG" >"$TXLOG.tmp"; then
    rm -f "$TXLOG.tmp"
    die "could not write $TXLOG"
  fi
  mv "$TXLOG.tmp" "$TXLOG"
}

# Estimate (simulate) on the node, send with the snapped nonce, wait for the receipt, log it. Stop on a revert.
# Usage: send STEP TIMEOUT [cast send args...]
send() {
  local step="$1" timeout="$2" out receipt status hash block gas
  shift 2
  if ! out="$(cast send "$@" "${SIGN[@]}" --nonce "$NONCE" --json --timeout "$timeout" 2>&1)"; then
    out="${out//${PK#0x}/<key>}"
    printf '%s\n' "$out" | redact >&2
    die "$step: the send failed. A transaction with nonce $NONCE may still be pending: check \`cast nonce $DEPLOYER --block pending\` and wait for it before rerunning"
  fi
  receipt="$out"
  hash="$(jq -r '.transactionHash // empty' <<<"$receipt" 2>/dev/null)" || true
  [[ "$hash" =~ ^0x[0-9a-fA-F]{64}$ ]] || die "$step: no receipt from cast (nonce $NONCE)"
  status="$(jq -r .status <<<"$receipt")"
  block="$(num "$(jq -r .blockNumber <<<"$receipt")")"
  gas="$(num "$(jq -r .gasUsed <<<"$receipt")")"
  log_tx "$step" "$hash" "$block" "$gas"
  [[ "$status" == 0x1 || "$status" == 1 ]] || die "$step: transaction $hash reverted"
  say "$step: $hash (block $block, gas $gas)"
  NONCE=$((NONCE + 1))
}

deploy_env() {
  env -u LOCK_SECONDS -u GRACE_SECONDS -u CONFIG_DELAY_SECONDS -u FAST_CAP_BPS -u CODEC -u SP1_VERIFIER -u OPERATOR \
    -u VERIFIER -u DEPLOYMENTS_OUT PRIVATE_KEY="$PK" COUNCIL="$COUNCIL" VERIFIER=zkvm SP1_PROGRAM_VKEY="$PROGRAM_VKEY" \
    MODEL_ID="$MODEL_ID" CONFIG_HASH="$CONFIG_HASH" CREATE3_LABEL="$LABEL" "$@"
}

# ---------------------------------------------------------------- 1. deploy
#
# forge only plans and checks the deployment (Deploy.s.sol, simulated on the target chain); cast sends each planned
# transaction. A create whose address already has code is skipped, which resumes a deployment that stopped.

PROXY=0x4e59b44847b379578588920ca78fbf26c0b4956c # deterministic deployment proxy (forge's CREATE2_FACTORY)
NAMES=(weth usdc codec sp1-verifier verifier config bridge gate)
PLANNED=0

salt_name() {
  local n
  for n in "${NAMES[@]}"; do
    if eq "$(c keccak "sekisho/$LABEL/$n")" "$1"; then
      echo "$n"
      return
    fi
  done
  die "a planned create has an unknown salt $1"
}

plan() {
  local start dry out rc
  say "planning the deployment: Deploy.s.sol simulated on the target (nothing is sent)"
  start="$(date +%s)"
  dry="$ROOT/contracts/broadcast/Deploy.s.sol/$SEPOLIA_CHAIN_ID/dry-run"
  rm -f "$PENDING" "$PLAN" "$dry/run-latest.json"
  set +e
  out="$(cd "$ROOT/contracts" && deploy_env DEPLOYMENTS_OUT="$PENDING" \
    forge script script/Deploy.s.sol --rpc-url "$ETH_RPC_URL" 2>&1)"
  rc=$?
  set -e
  printf '%s\n' "${out//${PK#0x}/<key>}" | redact | grep -E "^  (gate|verifier|sp1Verifier|council|operator) |Error|error" || true
  [[ "$rc" == 0 && -f "$PENDING" && -f "$dry/run-latest.json" ]] || die "the simulated deployment failed (forge exit $rc)"
  cp "$dry/run-latest.json" "$PLAN"
  # forge's records of this run hold the RPC URL (and its API key): remove them.
  rm -rf "$dry" "$ROOT/contracts/cache/Deploy.s.sol/$SEPOLIA_CHAIN_ID/dry-run"
  (($(jq -r '.timestamp / 1000 | floor' "$PLAN") >= start)) || die "the plan is older than this run"
  eq "$(jq -r .gate "$PENDING")" "$GATE" || die "the plan does not put the gate at $GATE"
  [[ "$(jq -r .chainId "$PENDING")" == "$SEPOLIA_CHAIN_ID" ]] || die "the plan ran on another chain"
  eq "$(jq -r .council "$PENDING")" "$COUNCIL" || die "the plan has another council"
  eq "$(jq -r .operator "$PENDING")" "$DEPLOYER" || die "the plan has another operator"
  eq "$(jq -r .programVKey "$PENDING")" "$PROGRAM_VKEY" || die "the plan has another program key"
  jq -e --arg d "$(printf '%s' "$DEPLOYER" | lower)" '[.transactions[].transaction.from | ascii_downcase] | all(. == $d)' \
    "$PLAN" >/dev/null || die "the plan has a transaction from another sender"
  PLANNED=1
  say "plan: $(jq '.transactions | length' "$PLAN") transactions, kept in ${PLAN#"$ROOT/"}"
}

stack_started() {
  has_code "$FACTORY" && has_code "$(call "$FACTORY" "addressOf(address,bytes32)(address)" "$DEPLOYER" "$(c keccak "sekisho/$LABEL/weth")")"
}

if ! has_code "$GATE"; then
  if ! stack_started; then
    plan
  elif [[ -f "$PLAN" && -f "$PENDING" ]]; then
    say "part of the stack exists: resuming the saved plan ${PLAN#"$ROOT/"}"
  else
    die "part of the stack exists but ${PLAN#"$ROOT/"} or ${PENDING#"$ROOT/"} is missing. To rebuild the plan, run this script on an Anvil fork started with --fork-block-number <a block before the first create in ${TXLOG#"$ROOT/"}> and copy its plan and pending files to these names."
  fi
  if [[ "$BROADCAST" == 0 ]]; then
    if [[ "$PLANNED" == 1 ]]; then rm -f "$PENDING" "$PLAN"; fi
    say "dry run done: the gate would land at $GATE. Nothing was sent. Rerun with --broadcast to send."
    exit 0
  fi
  n="$(jq '.transactions | length' "$PLAN")"
  for k in $(seq 0 $((n - 1))); do
    snap
    to="$(jq -r ".transactions[$k].transaction.to" "$PLAN")"
    data="$(jq -r ".transactions[$k].transaction.input" "$PLAN")"
    if eq "$to" "$PROXY"; then
      step="deploy create3-factory"
      want="$FACTORY"
    elif eq "$to" "$FACTORY"; then
      salt="0x${data:10:64}"
      step="deploy $(salt_name "$salt")"
      want="$(call "$FACTORY" "addressOf(address,bytes32)(address)" "$DEPLOYER" "$salt")"
    else
      die "the plan sends to $to, which is neither the CREATE2 proxy nor the factory"
    fi
    if has_code "$want"; then
      say "$step: already at $want"
      continue
    fi
    est="$(c estimate --from "$DEPLOYER" "$to" "$data")"
    [[ "$est" =~ ^[0-9]+$ ]] || die "$step: bad estimate $est"
    send "$step" 600 "$to" "$data" --gas-limit $((est * 12 / 10))
    has_code "$want" || die "$step: no code at $want"
  done
  has_code "$GATE" || die "the deployment did not create the gate at $GATE"
  mv "$PENDING" "$DEPLOY_JSON"
  say "deployed; addresses in ${DEPLOY_JSON#"$ROOT/"}"
elif [[ "$BROADCAST" == 0 ]]; then
  say "the gate already exists at $GATE: nothing to plan. Rerun with --broadcast to resume."
  exit 0
else
  say "the gate already exists at $GATE: resuming"
  if [[ ! -f "$DEPLOY_JSON" && -f "$PENDING" ]] && eq "$(jq -r .gate "$PENDING")" "$GATE" &&
    [[ "$(jq -r .chainId "$PENDING")" == "$SEPOLIA_CHAIN_ID" ]]; then
    mv "$PENDING" "$DEPLOY_JSON"
  fi
fi

# ---------------------------------------------------------------- checks on the deployed stack (read only)

[[ -f "$DEPLOY_JSON" ]] || die "no ${DEPLOY_JSON#"$ROOT/"} for the deployed gate"
eq "$(jq -r .gate "$DEPLOY_JSON")" "$GATE" || die "${DEPLOY_JSON#"$ROOT/"} names another gate"
WETH="$(jq -r .weth "$DEPLOY_JSON")"
USDC="$(jq -r .usdc "$DEPLOY_JSON")"
BRIDGE="$(jq -r .bridge "$DEPLOY_JSON")"
CONFIG="$(jq -r .config "$DEPLOY_JSON")"
CODEC="$(jq -r .codec "$DEPLOY_JSON")"
VERIFIER="$(jq -r .verifier "$DEPLOY_JSON")"
SP1="$(jq -r .sp1Verifier "$DEPLOY_JSON")"
for a in "$WETH" "$USDC" "$BRIDGE" "$CONFIG" "$CODEC" "$VERIFIER" "$SP1"; do has_code "$a" || die "no code at $a"; done
check() { eq "$(call "$@" | awk '{print $1}')" "$WANT" || die "check failed: $2 on $1 is not $WANT"; }
WANT="$GATE" check "$BRIDGE" "gate()(address)"
WANT="$BRIDGE" check "$GATE" "bridge()(address)"
WANT="$CONFIG" check "$GATE" "config()(address)"
WANT="$COUNCIL" check "$GATE" "council()(address)"
WANT="$COUNCIL" check "$CONFIG" "council()(address)"
WANT="$GRACE" check "$GATE" "GRACE()(uint64)"
WANT="$LOCK" check "$GATE" "LOCK()(uint64)"
WANT="$FAST_CAP_BPS" check "$GATE" "FAST_CAP_BPS()(uint16)"
WANT=0 check "$CONFIG" "currentEpoch()(uint64)"
WANT="$WETH" check "$BRIDGE" "tokenAt(uint256)(address)" 0
WANT="$USDC" check "$BRIDGE" "tokenAt(uint256)(address)" 1
WANT="$PROGRAM_VKEY" check "$VERIFIER" "PROGRAM_VKEY()(bytes32)"
WANT="$SP1" check "$VERIFIER" "SP1_VERIFIER()(address)"
WANT="$SP1_VERIFIER_HASH" check "$SP1" "VERIFIER_HASH()(bytes32)"
E0="$(call "$CONFIG" "epoch(uint64)" 0)"
eq "$(word "$E0" 0)" "$MODEL_ID" || die "epoch 0 has another model ID"
eq "$(word "$E0" 1)" "$CONFIG_HASH" || die "epoch 0 has another config hash"
[[ "$(num "$(word "$E0" 2)")" == 1 ]] || die "epoch 0 has another policy"
eq "$(word "$E0" 3)" "$(c abi-encode "f(address)" "$CODEC")" || die "epoch 0 has another codec"
eq "$(word "$E0" 4)" "$(fx .template_hash)" || die "epoch 0 has another template hash than the fixture"
eq "$(word "$E0" 5)" "$(c abi-encode "f(address)" "$VERIFIER")" || die "epoch 0 has another verifier"
[[ "$(call "$VERIFIER" "verify(bytes32,bytes)(bool)" "$PUBLIC" "$PROOF")" == true ]] || die "the deployed verifier refuses the wrapped proof"
[[ "$(call "$VERIFIER" "verify(bytes32,bytes)(bool)" "$TAG" "$PROOF")" == false ]] || die "the deployed verifier accepts the proof for another claim"
say "deployed stack checked: timers, cap, council, epoch 0, verifier; it accepts the wrapped proof (eth_call)"

token_of() { case "$1" in WETH) echo "$WETH" ;; USDC) echo "$USDC" ;; *) die "unknown token $1" ;; esac; }
bal() { call "$1" "balanceOf(address)(uint256)" "$2" | awk '{print $1}'; }
count() { call "$GATE" "withdrawalCount()(uint256)"; }
withdrawal() { call "$GATE" "getWithdrawal(uint256)" "$1"; } # raw: token, amount, recipient, queuedAt, unlockAt, epoch, status, verdict, features

# ---------------------------------------------------------------- 2. deposits

snap
COUNT="$(count)"
if [[ "$COUNT" != 0 ]]; then
  # Once a withdrawal is queued the deposits were made (step 3 checked the balance before it), and a payout may
  # since have moved the balance.
  say "deposits made before withdrawal 1"
else
  for i in $(seq 0 $(($(fx '.deposits | length') - 1))); do
    snap
    sym="$(fx ".deposits[$i].token")"
    amount="$(fx ".deposits[$i].amount")"
    token="$(token_of "$sym")"
    have="$(bal "$token" "$BRIDGE")"
    if [[ "$have" == "$amount" ]]; then
      say "deposit $sym already made"
      continue
    fi
    [[ "$have" == 0 ]] || die "the bridge holds $have $sym, not 0 or $amount: someone else deposited; this stack cannot match the fixture"
    if less "$(bal "$token" "$DEPLOYER")" "$amount"; then
      send "mint $sym" 600 "$token" "mint(address,uint256)" "$DEPLOYER" "$amount"
    fi
    if less "$(call "$token" "allowance(address,address)(uint256)" "$DEPLOYER" "$BRIDGE" | awk '{print $1}')" "$amount"; then
      send "approve $sym" 600 "$token" "approve(address,uint256)" "$BRIDGE" "$amount"
    fi
    send "deposit $sym" 600 "$BRIDGE" "deposit(address,uint256,address)" "$token" "$amount" "$DEPLOYER"
    [[ "$(bal "$token" "$BRIDGE")" == "$amount" ]] || die "the bridge does not hold $amount $sym after the deposit"
  done
fi

# ---------------------------------------------------------------- 3. withdrawals

check_hashes() {
  local i="$1" id="$2"
  eq "$(call "$GATE" "requestHashOf(uint256,uint8)(bytes32)" "$id" 1)" "$(fx ".withdrawals[$i].request_hash.CLEAN")" ||
    die "withdrawal $id: the CLEAN request hash differs from the fixture"
  eq "$(call "$GATE" "requestHashOf(uint256,uint8)(bytes32)" "$id" 2)" "$(fx ".withdrawals[$i].request_hash.SUSPICIOUS")" ||
    die "withdrawal $id: the SUSPICIOUS request hash differs from the fixture"
}

N="$(fx '.withdrawals | length')"
for i in $(seq 0 $((N - 1))); do
  snap
  id="$(fx ".withdrawals[$i].id")"
  COUNT="$(count)"
  if ((id <= COUNT)); then
    check_hashes "$i" "$id"
    say "withdrawal $id already queued, request hashes match"
    continue
  fi
  ((id == COUNT + 1)) || die "withdrawal $id is not next (count $COUNT)"
  NOW="$(now)"
  if ((COUNT == 0)); then
    LEFT=$((3600 - NOW % 3600))
    ((LEFT >= MIN_HOUR_LEFT)) || die "only $LEFT s left in this clock hour (need $MIN_HOUR_LEFT): every withdrawal must land in one hour. Run again after the hour turns."
  else
    H1=$(($(num "$(word "$(withdrawal 1)" 3)") / 3600))
    ((NOW / 3600 == H1)) || die "the clock hour of withdrawal 1 has passed: withdrawal $id would count in another hour and its request would differ from the fixture. This stack cannot match the fixture any more (a new CREATE3 label needs new proofs)."
  fi
  token="$(token_of "$(fx ".withdrawals[$i].token")")"
  [[ "$(bal "$token" "$BRIDGE")" == "$(fx ".withdrawals[$i].bridge_balance_at_queue")" ]] ||
    die "withdrawal $id: the bridge balance differs from the fixture's"
  send "queue $id" 180 "$BRIDGE" "finaliseWithdrawal(address,uint256,address,bytes32)" "$token" \
    "$(fx ".withdrawals[$i].amount")" "$(fx ".withdrawals[$i].recipient")" "$(fx ".withdrawals[$i].l2_tx_hash")" \
    "${FAST_FEES[@]}"
  [[ "$(count)" == "$id" ]] || die "withdrawal $id: the gate counts $(count)"
  check_hashes "$i" "$id"
done

# ---------------------------------------------------------------- 4. verdict

snap
W="$(withdrawal "$PRIMARY")"
STATUS="$(num "$(word "$W" 6)")"
QUEUED_AT="$(num "$(word "$W" 3)")"
if [[ "$STATUS" == 1 ]]; then
  NOW="$(now)"
  ((NOW + 60 < QUEUED_AT + GRACE)) || die "the GRACE window of withdrawal $PRIMARY ends at $((QUEUED_AT + GRACE)) (now $NOW): the wrapped proof can no longer be used on this stack"
  GOT="$(call "$GATE" "claimDigestOf(uint256,uint8)(bytes32)" "$PRIMARY" "$KIND")"
  eq "$GOT" "$PUBLIC" || die "claimDigestOf($PRIMARY, $VERDICT) is $GOT, not the wrapped proof's $PUBLIC: not submitting"
  say "submitting the verdict, $((QUEUED_AT + GRACE - NOW)) s before GRACE ends"
  send "verdict $PRIMARY $VERDICT" 600 "$GATE" "submitVerdict(uint256,uint8,bytes)" "$PRIMARY" "$KIND" "$PROOF" \
    "${FAST_FEES[@]}"
  W="$(withdrawal "$PRIMARY")"
  STATUS="$(num "$(word "$W" 6)")"
fi
[[ "$STATUS" == "$WANT_STATUS" ]] || die "withdrawal $PRIMARY has status $STATUS, expected $WANT_STATUS"
[[ "$(num "$(word "$W" 7)")" == "$KIND" ]] || die "withdrawal $PRIMARY reached status $STATUS without the $VERDICT verdict (escalated?)"
case "$STATUS" in 2) say "withdrawal $PRIMARY released by the verified $VERDICT verdict" ;; 3) say "withdrawal $PRIMARY locked by the verified $VERDICT verdict until $(num "$(word "$W" 4)")" ;; esac
if ((N > 1)); then
  say "withdrawals 1 to $((PRIMARY - 1)) have no verdict: after GRACE anyone can escalate them, and from $(($(num "$(word "$(withdrawal 1)" 3)") + LOCK)) they can pay out unless the council cancels them"
fi
say "done. Transactions in ${TXLOG#"$ROOT/"}"
