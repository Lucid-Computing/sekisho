#!/usr/bin/env bash
# Start Anvil, deploy the Sekisho stack with the real PromptCodec and MockVerifier (or ZkVmVerifier with
# VERIFIER=zkvm), seed deposits, print the addresses and write deployments/anvil.json. SPEC § 8.
# By default it runs the chain only (MILESTONES M2). DEVNET_PIPELINE also starts the pipeline
# (`sekisho run`, SPEC § 3 and § 8) against this devnet, with its keeper and its HTTP status feed.
#
# Environment (all optional):
#   ANVIL_PORT        port for Anvil (default 8545; must be free)
#   ANVIL_TIMESTAMP   genesis block timestamp in seconds (default: now). Set it before a scenario's
#                     timestamps to replay fixtures/scenarios (they start at T0 = 1796126400).
#   DEVNET_DETACH=1   leave Anvil running in the background and exit (prints its PID)
#   DEVNET_NAME       name of the JSON under deployments/ (default anvil: deployments/anvil.json)
#   DEPLOYMENTS_OUT   extra copy of the JSON (forge may only write under <repo>/deployments/)
#   CODEC             address of an IPromptCodec already on the devnet (default: deploy PromptCodec)
#   LOCK_SECONDS, GRACE_SECONDS, CONFIG_DELAY_SECONDS, FAST_CAP_BPS   passed to Deploy.s.sol
#   VERIFIER=zkvm     deploy ZkVmVerifier instead of MockVerifier, read by Deploy.s.sol. Needs
#                     SP1_PROGRAM_VKEY (the guest's program key). Without SP1_VERIFIER, SP1's v6.1.0 Groth16
#                     verifier is deployed after the gate, so the gate keeps its fixture address.
#   DEVNET_PIPELINE   unset (default): chain only. fixtures | mock | auto | offline: also start
#                     `sekisho run` with that prover backend. fixtures serves the precomputed proofs in
#                     fixtures/manifest.json (none are published yet, so every job waits and the keeper
#                     escalates). mock is the labelled stand-in on MockVerifier: not verified by proof.
#                     The app's stand-in (its page and its Runs screen) needs DEVNET_PIPELINE unset: the
#                     pipeline would act on the withdrawals the app posts and re-arm the shared MockVerifier
#                     (app/README.md).
#   DEVNET_STATUS_PORT   port of the pipeline's status feed (default 8787)
#
# The web app reads the same deployments/<name>.json: see app/README.md (cd app && pnpm dev).
#
# Roles use Anvil's well-known default accounts (public test keys, Anvil only, never use them elsewhere):
#   account 0 deployer, account 1 council, account 2 operator, account 3 depositor.
# With the defaults the addresses are deterministic (account 0 from nonce 0). fixtures/scenarios pin the
# gate address this gives; contracts/test/integration/Scenarios.t.sol checks it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"

PORT="${ANVIL_PORT:-8545}"
RPC="http://127.0.0.1:${PORT}"
NAME="${DEVNET_NAME:-anvil}"
[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "devnet: DEVNET_NAME must be a plain file name" >&2; exit 1; }
OUT="$ROOT/deployments/${NAME}.json" # forge may only write under deployments/ (foundry.toml fs_permissions)
COPY_TO="${DEPLOYMENTS_OUT:-}"
DETACH="${DEVNET_DETACH:-0}"
LOG="${TMPDIR:-/tmp}/sekisho-anvil-${PORT}.log"

DEPLOYER_PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
COUNCIL_PK=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
OPERATOR_PK=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
DEPOSITOR_PK=0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6

for tool in anvil forge cast; do
  command -v "$tool" >/dev/null || { echo "devnet: $tool not found (install Foundry)" >&2; exit 1; }
done

if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; then
  echo "devnet: something already answers on $RPC; set ANVIL_PORT to a free port" >&2
  exit 1
fi

mkdir -p "$ROOT/deployments"

ANVIL_ARGS=(--port "$PORT" --chain-id 31337)
if [[ -n "${ANVIL_TIMESTAMP:-}" ]]; then ANVIL_ARGS+=(--timestamp "$ANVIL_TIMESTAMP"); fi
anvil "${ANVIL_ARGS[@]}" >"$LOG" 2>&1 &
ANVIL_PID=$!

cleanup() {
  if [[ -n "${PIPELINE_PID:-}" ]] && kill -0 "$PIPELINE_PID" 2>/dev/null; then
    kill "$PIPELINE_PID" 2>/dev/null || true
    wait "$PIPELINE_PID" 2>/dev/null || true
  fi
  if [[ -n "${ANVIL_PID:-}" ]] && kill -0 "$ANVIL_PID" 2>/dev/null; then
    kill "$ANVIL_PID" 2>/dev/null || true
    wait "$ANVIL_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

for _ in $(seq 1 50); do
  cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break
  sleep 0.2
done
[[ "$(cast chain-id --rpc-url "$RPC")" == "31337" ]] || { echo "devnet: anvil did not start, see $LOG" >&2; exit 1; }

COUNCIL="$(cast wallet address --private-key "$COUNCIL_PK")"
OPERATOR="$(cast wallet address --private-key "$OPERATOR_PK")"

echo "devnet: anvil pid $ANVIL_PID on $RPC"
echo "devnet: deploying"
(
  cd "$ROOT/contracts"
  PRIVATE_KEY="$DEPLOYER_PK" COUNCIL="$COUNCIL" OPERATOR="$OPERATOR" DEPLOYMENTS_OUT="$OUT" \
    forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --broadcast --slow -q
)
echo "devnet: seeding deposits"
(
  cd "$ROOT/contracts"
  PRIVATE_KEY="$DEPOSITOR_PK" DEPLOYMENTS_OUT="$OUT" \
    forge script script/Seed.s.sol:Seed --rpc-url "$RPC" --broadcast --slow -q
)

json_get() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$OUT" "$1"; }
WETH="$(json_get weth)"
USDC="$(json_get usdc)"
BRIDGE="$(json_get bridge)"
GATE="$(json_get gate)"
if [[ -n "$COPY_TO" && "$COPY_TO" != "$OUT" ]]; then cp "$OUT" "$COPY_TO"; fi
echo "devnet: deployed (from $OUT)"
cat "$OUT"
echo
echo "devnet: bridge holds $(cast call "$WETH" 'balanceOf(address)(uint256)' "$BRIDGE" --rpc-url "$RPC") mWETH base units"
echo "devnet: bridge holds $(cast call "$USDC" 'balanceOf(address)(uint256)' "$BRIDGE" --rpc-url "$RPC") mUSDC base units"
echo "devnet: gate $GATE, council $COUNCIL, operator $OPERATOR"
echo "devnet: codec $(json_get codec), template hash $(json_get templateHash)"
ROUTE="$(json_get verifierRoute)"
if [[ "$ROUTE" == 0x6d6f636b* ]]; then
  echo "devnet: verifier is MockVerifier (route \"mock\"): verdicts here are not verified by proof"
elif [[ "$ROUTE" == 0x7370312d67726f74683136* ]]; then
  echo "devnet: verifier is ZkVmVerifier (route \"sp1-groth16\"), program key $(json_get programVKey)"
fi
echo "devnet: web app: cd app && SEKISHO_DEPLOYMENT=$NAME SEKISHO_RPC_URL=$RPC pnpm dev"
PIPELINE="${DEVNET_PIPELINE:-}"
if [[ -n "$PIPELINE" ]]; then
  case "$PIPELINE" in fixtures | mock | auto | offline) ;; *)
    echo "devnet: DEVNET_PIPELINE must be fixtures, mock, auto or offline" >&2
    exit 1
    ;;
  esac
  command -v uv >/dev/null || { echo "devnet: uv not found (needed for the pipeline)" >&2; exit 1; }
  STATUS_PORT="${DEVNET_STATUS_PORT:-8787}"
  PIPELINE_LOG="${TMPDIR:-/tmp}/sekisho-pipeline-${PORT}.log"
  JOURNAL="${TMPDIR:-/tmp}/sekisho-journal-${PORT}.jsonl"
  : >"$JOURNAL" # a fresh journal per devnet
  (
    cd "$ROOT/pipeline"
    SEKISHO_RPC_URL="$RPC" SEKISHO_DEPLOYMENT="$OUT" SEKISHO_BACKEND="$PIPELINE" \
      SEKISHO_STATUS_PORT="$STATUS_PORT" SEKISHO_JOURNAL="$JOURNAL" \
      exec uv run --quiet sekisho run
  ) >"$PIPELINE_LOG" 2>&1 &
  PIPELINE_PID=$!
  for _ in $(seq 1 100); do
    curl -fs "http://127.0.0.1:${STATUS_PORT}/health" >/dev/null 2>&1 && break
    kill -0 "$PIPELINE_PID" 2>/dev/null || { echo "devnet: the pipeline stopped, see $PIPELINE_LOG" >&2; exit 1; }
    sleep 0.2
  done
  echo "devnet: pipeline pid $PIPELINE_PID, backend $PIPELINE, log $PIPELINE_LOG"
  echo "devnet: status feed http://127.0.0.1:${STATUS_PORT}/status"
  echo "devnet: the pipeline relays verdicts here, so do not use the app's stand-in (its page, its Runs screen) on this devnet (app/README.md)"
else
  echo "devnet: chain only; set DEVNET_PIPELINE=fixtures (or mock) to start the pipeline too"
fi

if [[ "$DETACH" == "1" ]]; then
  trap - EXIT INT TERM
  echo "devnet: anvil left running, pid $ANVIL_PID (stop it with: kill $ANVIL_PID)"
  if [[ -n "${PIPELINE_PID:-}" ]]; then
    echo "devnet: pipeline left running, pid $PIPELINE_PID (stop it with: kill $PIPELINE_PID)"
  fi
  exit 0
fi

echo "devnet: anvil running; press Ctrl-C to stop"
wait "$ANVIL_PID"
