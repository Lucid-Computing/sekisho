# app

The Sekisho web app: Vite, React, TypeScript, viem and wagmi. Spec: [docs/SPEC.md § 5](../docs/SPEC.md#5-web-app).

It talks to the chain directly. It needs no pipeline: the Monitor builds its feed from the gate's events.

## Screens

| Screen | What it shows |
|---|---|
| Bridge | Bridge balances, deposits, fast-path outflow and cap. On Anvil: deposit, and post a withdrawal as the operator |
| Monitor | Every withdrawal: features at queue time, status, verdict, verifier route, timers, gas used. On Anvil: escalate and finalize once allowed |
| Council | Pending and locked withdrawals with Cancel and Release early; the config epochs and any pending change |
| Inspector | One withdrawal: the prompt decoded from `requestOf` with `fixtures/template/vocab_subset.json`, request hash, claim digest, model ID, verifier route, verification transaction, and what the proof shows and does not show |
| Scenarios | Buttons that run D1 to D4 on the Anvil devnet |

## The mock route

`scripts/devnet.sh` deploys `MockVerifier` (route `mock`). It checks no proof. The app says so on every screen, and never labels a mock verdict "verified by proof".

On Anvil the Scenarios screen stands in for the prover: it tells `MockVerifier` to accept the gate's own claim digest for the scenario's expected verdict, then submits the verdict. No model runs and no proof is made. Real proofs need the GPU session (M3) and the SP1 wrap (M4). The Inspector therefore calls such a verdict word the "prompt word", chosen by the mock stand-in, never "the model's word". With no verdict yet, its proof box says nothing has been verified, whatever the epoch's route.

The Scenarios screen must be the only relayer: run it on a chain-only devnet (`DEVNET_PIPELINE` unset, the default). A pipeline started with `DEVNET_PIPELINE` sees every withdrawal the app posts, submits its own verdict about a second later and re-arms the shared `MockVerifier`. Each scenario checks that its withdrawal is still in the state it expects before acting, and stops with "another relayer (the pipeline ...) acted on #id" if not.

The browser signs with Anvil's public default accounts, as `scripts/devnet.sh` assigns them: 0 relays verdicts and calls `escalate` and `finalize`, 1 is the council, 2 the operator, 3 the depositor. The app uses these keys only when the chain id is 31337.

## Run it

Needs Node 22 and pnpm, and Foundry for the devnet.

```sh
make devnet                 # in one terminal: Anvil on 8545, writes deployments/anvil.json
cd app
pnpm install
pnpm dev                    # http://localhost:5173
```

The dev and preview servers serve `/sekisho-config.json`, read on every request, so a restarted devnet needs no rebuild. Two environment variables change it:

| Variable | Default | Meaning |
|---|---|---|
| `SEKISHO_DEPLOYMENT` | `anvil` | A name under `deployments/`, or a path to a deployment JSON |
| `SEKISHO_RPC_URL` | `http://127.0.0.1:8545` | JSON-RPC URL of the chain |

The scenarios share one devnet and run in order. D1's request hash equals `fixtures/scenarios/D1.json` only when D1 runs first on a fresh devnet. D4 moves the chain clock forward, so run it last. Restart the devnet to start over.

### Public site

`https://sekisho.xyz` serves the built app read-only against the live Sepolia D1 stack (`deployments/sepolia-D1.json`) through a public RPC (`sepolia.gateway.tenderly.co`). `pnpm site` builds `dist/` and writes `dist/sekisho-config.json` with `scripts/site-config.mjs`; the event feed starts at the stack's first deployment block (`fromBlock`). `pnpm deploy:site` deploys it to the `sekisho` Cloudflare Worker (`wrangler.jsonc`) and needs `CLOUDFLARE_ACCOUNT_ID` for the Lucid Computing account. Off Anvil the app polls every 12 s and sends no transactions.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Vite dev server |
| `pnpm build` | Type-check (app and Node configs), then build to `dist/` |
| `pnpm preview` | Serve `dist/` |
| `pnpm lint` | ESLint, then check that `src/generated/abis.ts` matches `contracts/out` |
| `pnpm test` | Vitest unit tests: prompt decoding, request file and hash, claim digest, formatting, timers, the event feed, the deployment loader |
| `pnpm gen:abi` | Regenerate `src/generated/abis.ts` from `contracts/out` (run `forge build` first). Never edit the ABIs by hand |
| `pnpm e2e` | Build, then run Playwright (Chromium) on a fresh devnet |

`make app` runs lint, test and build (part of `make check`). `make app-e2e` runs `pnpm e2e` from the repository root.

## End-to-end tests

`pnpm e2e` builds the app, then `e2e/global-setup.ts`:

1. picks two free ports;
2. runs `scripts/devnet.sh` with `ANVIL_PORT`, `DEVNET_DETACH=1` and `DEVNET_NAME=app-e2e-<port>`;
3. serves `dist/` with `vite preview` against that deployment.

`e2e/scenarios.spec.ts` runs D1 to D4 from the Scenarios screen and checks the outcomes in Monitor, Council, Inspector and Bridge. The teardown stops Anvil and the preview server, and deletes `deployments/app-e2e-<port>.json`.

Install the browser once with `pnpm exec playwright install chromium`. Set `E2E_SCREENSHOTS=<dir>` to save full-page screenshots at key points.
