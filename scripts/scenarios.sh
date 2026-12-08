#!/usr/bin/env bash
# Run scenarios D1 to D4 from the CLI against a fresh devnet (MILESTONES M5: "one command runs D1 to D4
# from the CLI"). Starts scripts/devnet.sh detached on a free port with Anvil's genesis at the
# scenarios' T0, runs `sekisho replay all` (each scenario from the same fresh state, by evm_snapshot and
# evm_revert), then stops Anvil and removes the deployment JSON.
#
# Today the devnet's verifier is MockVerifier, so the pipeline uses its labelled mock stand-in: every
# line says route=mock and "not verified by proof". With ZkVmVerifier and the published proofs (M4, M3),
# set SEKISHO_BACKEND=fixtures.
#
# Environment (optional): ANVIL_PORT (default: a free port), SEKISHO_BACKEND (default auto),
# SCENARIOS (default "all"; or one of D1 D2 D3 D4).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"
T0=1796126400 # fixtures/scenarios: 2026-12-01T12:00:00Z

PORT="${ANVIL_PORT:-$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')}"
NAME="scenarios-${PORT}"
OUT="$ROOT/deployments/${NAME}.json"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sekisho-scenarios.XXXXXX")"
ANVIL_PID=""

cleanup() {
  if [[ -n "$ANVIL_PID" ]]; then kill "$ANVIL_PID" 2>/dev/null || true; fi
  rm -f "$OUT"
}
trap cleanup EXIT INT TERM

log="$WORK/devnet.log"
# The fixtures pin the default deployment: drop any deploy overrides from the environment.
if ! env -u CODEC -u LOCK_SECONDS -u GRACE_SECONDS -u CONFIG_DELAY_SECONDS -u FAST_CAP_BPS -u DEPLOYMENTS_OUT \
  -u DEVNET_PIPELINE ANVIL_PORT="$PORT" ANVIL_TIMESTAMP="$T0" DEVNET_DETACH=1 DEVNET_NAME="$NAME" \
  "$ROOT/scripts/devnet.sh" >"$log" 2>&1; then
  cat "$log" >&2
  exit 1
fi
ANVIL_PID="$(sed -n 's/.*anvil left running, pid \([0-9]*\).*/\1/p' "$log")"
echo "scenarios: devnet on port $PORT (anvil pid $ANVIL_PID), work dir $WORK"

cd "$ROOT/pipeline"
SEKISHO_RPC_URL="http://127.0.0.1:${PORT}" SEKISHO_DEPLOYMENT="$OUT" SEKISHO_WORK_DIR="$WORK" \
  SEKISHO_JOURNAL="$WORK/journal.jsonl" uv run --quiet sekisho replay "${SCENARIOS:-all}"
