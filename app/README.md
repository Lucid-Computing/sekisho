# app

The Sekisho web app: Vite, React, TypeScript, viem and wagmi. Spec: [docs/SPEC.md § 5](../docs/SPEC.md#5-web-app).

It talks to the chain directly. It needs no pipeline: it builds its feed from the gate's events.

## Screens

The app is one page. Two screens of depth sit behind it.

| Screen | What it shows |
|---|---|
| The page (`#/`) | A top bar, a widget, and a stage. The widget takes one withdrawal through four steps: Request, Maverick, Proof, Gate. The top bar holds the place badge, `About` and `Runs` on the left, and `Reset`, `Activity` and the wallet on the right; `+1 h` and `+7 d` appear inline next to active countdowns. The stage draws the vault, the line with its two stops, the gate and the wallet from the chain's state |
| Details (`#/pass/<id>`) | One withdrawal: summary strip, transactions, interactive 32×32 token forge (open by default, with on-chain rejection buttons when pending on a proof route), plus disclosures for the decoded prompt, claim hashes, local checks, and epoch parameters |
| Runs (`#/runs`) | On Anvil: buttons that run D1 to D4. Otherwise: the recorded Sepolia transactions from `deployments/<name>.txs.json` |
| About (`#/about`) | Visual 4-step pipeline, gate rules, how the sandbox demo works, measured Sepolia numbers with sources, and limits |

Addresses of earlier versions still open something: `#/inspector/<id>` opens Details, `#/scenarios` opens Runs, any other hash opens the page.

`Activity` lists every withdrawal at the gate, newest first. Each row links to its Details and carries what the gate allows now: the council's cancel and release, `Escalate` and `Finalize` when due.

"Try to forge it" on Details changes tokens of the request in the browser and recomputes the request hash and the claim digest. It shows that a changed request no longer matches the digest the gate asks its verifier for. It sends nothing to the chain.

## What the widget does, by mode

| Mode | Where | What happens |
|---|---|---|
| Run on record | Sandbox, for D1 No. 01 (1.5 mWETH) and D2 No. 05 (150 mWETH) | The chat replays the recorded word. The Proof step brings out the recorded proof. The gate in the tab verifies it, and the page says `Verified` |
| No reply on record | Sandbox, `Other amount`, or a number with no run on record | The form says first that no reply will come. The message is sent and no reply comes. Wait the grace hour or press `+1 h`, then `Escalate`: the withdrawal is held with reason `timeout`. Then the council cancels or releases it, or anyone finalizes it after the lock (`+7 d`) |
| Mock route | Anvil devnet | No model runs and no proof exists. You choose the stand-in's word. The page never says `Verified` |

`Verified`, in yellow, means the gate accepted the verdict on route `sp1-groth16`. It shows only after the verdict transaction has succeeded. Nothing else is yellow.

The form's line `Fast path, 24 h` shows `fastOutflow24h + amount` over the cap. The cap is `FAST_CAP_BPS` of the bridge's balance (500, so 5%, read from the gate on the devnet and on both Sepolia stacks). Past it the line says `Over cap`: a CLEAN verdict would then lock the withdrawal with reason `cap`.

## The sandbox

A stack with a recorded deployment (the two Sepolia stacks) opens as a sandbox: a chain that runs in the tab (`src/sandbox`, `@ethereumjs/vm`). At start the app reads the stack's deployment transactions from Sepolia by hash and runs them again, so the contracts sit at their Sepolia addresses with the same code. Nothing is sent to Sepolia.

- **Where a stack starts.** D1 starts empty: you request withdrawal No. 01, the one on record. D2 starts with the recorded `queue 1` to `queue 4` replayed: four withdrawals of 150 mWETH wait, and you request the fifth, the one on record.
- **Wallet.** The sandbox starts connected to a demo wallet matching the active stack's recipient (`0xA11cE0…` on D1, `0xBAd0…0005` on D2) plus the stack's council account (no key). Council actions (`Cancel`, `Release`) require switching to the council account via the inline `Switch to council` button or the top-bar wallet menu.
- **Model and proof.** The app runs neither. For the recorded withdrawals it replays the precomputed Sepolia verdict and proof, and the gate in the sandbox verifies that proof with the real verifier code. Any custom amount has no precomputed proof: it waits the grace hour (or skips inline with `+1 h`), then escalates.
- **Wrong proofs.** Details opens the interactive 32×32 token forge by default, and for pending withdrawals on a proof route lets you send a wrong verdict, a 1-byte-flipped proof, or another withdrawal's proof to the gate (all revert with `ProofRejected`).
- **Time.** The sandbox clock follows the wall clock. Inline `+1 h` and `+7 d` buttons appear next to active grace and lock countdowns. If the clock hour rolls over before D2's fifth withdrawal is queued, the sandbox restarts automatically.
- **Storage.** What you send is kept for the tab (session storage) and replayed on a reload. A new tab or visit starts fresh from the deployment. Transactions read from Sepolia are cached in local storage. `Reset` in the top bar resets the sandbox.
- **One page, two scenarios.** Step 1 offers `Normal withdrawal` (1.5 mWETH, D1) and `Drain attack` (150 mWETH, D2). Choosing one switches stacks on the same page. `New withdrawal` restarts a finished scenario fresh.
- **Place.** The top bar says `Sandbox`: it is the only mode offered for the Sepolia stacks. The app does not show Sepolia itself.

## Design

A sekisho (関所) was a checkpoint on the highways of Edo-period Japan: a traveller showed a sealed pass, or waited. The page is small: a widget for one withdrawal, floating above a stage that draws where the money is. The ground is near black. The one typeface is Geist Mono (OFL), self-hosted through the `@fontsource-variable/geist-mono` package: the app asks no font service at run time.

| File | Role |
|---|---|
| `src/ui/sekisho.css` | The look of the page. Its header lists the rules |
| `src/ui/legacy.css` | The look of Details and Runs, scoped under the class `legacy` |
| `src/page/` | The page: top bar, widget and its four steps, Activity, the stage's mount. `model.tsx` derives everything the widget shows |
| `src/lib/flow.ts`, `src/lib/form.ts`, `src/lib/chat.ts` | Pure logic with unit tests: the step a withdrawal stands on and the widget's one button; the form's start, the cap line and the check that a request still matches the record; the prompt as a chat |
| `src/stage/` | The stage: `scene.ts` says what to draw as a pure function of the app's state, `layout.ts` where, `engine.ts` draws it on a canvas |
| `src/state/` | The feed from the gate's events, the chain's clock, the wallet, the runs on record (`recorded.ts`), where each replay stands (`prover.tsx`), the visit's pointer (`session.tsx`) |
| `src/sandbox/` | The chain in the tab: the EVM behind the JSON-RPC methods viem calls (`chain.ts`), its start from the recorded transactions (`setup.ts`, `boot.ts`), who sends (`signer.ts`) |
| `src/ui/Wallet.tsx` | The connect button and dialog, the account menu, the place menu |
| `src/screens/`, `src/ui/Pass.tsx`, `src/ui/RequestSquare.tsx`, `src/ui/common.tsx` | Details and Runs, and their parts: the withdrawal summary strip and seal, the interactive token forge, shared components |

Rules the app keeps:

- Yellow means one thing: verified by proof. Red means FLAG and held. Green means CLEAN.
- Succinct's mark stands beside `Prove verdict` and `Proved` only, never on the mock route: SP1 wraps the proof.
- The app shows what the chain says. Every number is read from the chain or from the record, and names its source.
- A state is always a word. Colour and marks only repeat it.
- Motion needs a cause: a transaction moves a packet, a proof is checked. Under `prefers-reduced-motion` nothing plays.
- Desktop first. On a narrower window the stage draws a smaller vault and wallet (three sizes); under the smallest one that holds, or under about 640 px high, the stage is dropped (`src/stage/layout.ts`, [SPEC § 5.7](../docs/SPEC.md#57-look-and-sizes)). Narrower windows drop more; nothing is redesigned for them.

## The mock route

`scripts/devnet.sh` deploys `MockVerifier` (route `mock`). It checks no proof. The app says so wherever a word shows, and never labels a mock verdict "verified by proof".

On the page, step 2 is named `Mock`: you pick `CLEAN` or `FLAG` directly. The app then tells `MockVerifier` to accept the gate's own claim digest for that verdict and submits it. No model runs and no proof is made. The app labels it as a mock verdict (no proof checked), never a model verdict or verified by proof. The Runs screen does the same for D1 to D4. With no verdict yet, Details says no verdict yet, whatever the epoch's route.

The app must be the only relayer: run it on a chain-only devnet (`DEVNET_PIPELINE` unset, the default). A pipeline started with `DEVNET_PIPELINE` sees every withdrawal the app posts, submits its own verdict about a second later and re-arms the shared `MockVerifier`. Each scenario on Runs checks that its withdrawal is still in the state it expects before acting, and stops with "another relayer (the pipeline ...) acted on #id" if not.

The browser signs with Anvil's public default accounts, as `scripts/devnet.sh` assigns them: 0 is the connected wallet and relays verdicts, `escalate` and `finalize`; 1 is the council; 2 is the operator. The app uses these keys only when the chain id is 31337.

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
| `SEKISHO_DEPLOYMENT` | `anvil` | A name under `deployments/`, or a path to a deployment JSON. Several stacks on one chain: a comma separated list |
| `SEKISHO_RPC_URL` | `http://127.0.0.1:8545` | JSON-RPC URL of the chain |

### The Sepolia stacks

Point the app at the Sepolia stacks and a Sepolia RPC that still serves their transactions by hash (the sandbox reads nothing else from it). `SEKISHO_DEPLOYMENT` takes one name or several, comma separated; the widget's first step offers each one's run on record, and `?stack=<name>` picks the one to open on:

```sh
SEKISHO_DEPLOYMENT=sepolia-D1,sepolia-D2 SEKISHO_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com pnpm dev
```

Each stack opens as a sandbox (see above), the only mode offered: the app does not show Sepolia itself. It reads Sepolia only for the recorded transactions, by hash. The Runs screen shows the recorded transactions of each run on that chain, reverted ones included: a refused proof emits no event, so it appears there and not in Activity. The page shows the RPC's host only, never its path or key.

On Anvil the scenarios on Runs share one devnet and run in order. D1's request hash equals `fixtures/scenarios/D1.json` only when D1 runs first on a fresh devnet. D4 moves the chain clock forward, so run it last. Restart the devnet to start over.

## Check it

| Command | What it checks |
|---|---|
| `make app` (repository root) | `pnpm lint`, `pnpm test`, `pnpm build`. Part of `make check` |
| `pnpm e2e`, or `make app-e2e` from the root | The built app in Chromium on a fresh Anvil devnet, mock route (below) |
| `SEKISHO_LIVE_RPC=<Sepolia RPC URL> pnpm exec vitest run src/sandbox/boot.live.test.ts` | The sandbox against Sepolia: it replays both stacks, sends the recorded withdrawals and proofs to the gate in the sandbox, and checks that altered proofs are refused. It only reads from Sepolia |

### Public site

`pnpm site` builds `dist/` and writes `dist/sekisho-config.json` with `scripts/site-config.mjs`: the Sepolia stacks D1 and D2, in the shape the dev server serves, read through a public RPC (`sepolia.gateway.tenderly.co`, which serves the recorded transactions by hash). The app opens them as a sandbox, the only mode, and sends nothing to Sepolia. `pnpm deploy:site` deploys `dist/` to the `sekisho` Cloudflare Worker (`wrangler.jsonc`) behind `https://sekisho.xyz`; it needs `CLOUDFLARE_ACCOUNT_ID` for the Lucid Computing account, and the owner's approval, since it is public. CI does it on its own: after `ci` passes on a push to `main`, `.github/workflows/site.yml` builds that commit and deploys it, with the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Without them it deploys nothing.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Vite dev server |
| `pnpm build` | Type-check (app and Node configs), then build to `dist/` |
| `pnpm preview` | Serve `dist/` |
| `pnpm lint` | ESLint, then check that `src/generated/abis.ts` matches `contracts/out` |
| `pnpm test` | Vitest unit tests: prompt decoding, the prompt as a chat, request file and hash, claim digest, formatting, timers, the event feed, the deployment loader, the widget's steps, the form and its cap line, the stage's scene and layout, the sandbox chain and its setup |
| `pnpm gen:abi` | Regenerate `src/generated/abis.ts` from `contracts/out` (run `forge build` first). Never edit the ABIs by hand |
| `pnpm e2e` | Build, then run Playwright (Chromium) on a fresh devnet |

## End-to-end tests

`pnpm e2e` builds the app, then `e2e/global-setup.ts`:

1. picks two free ports;
2. runs `scripts/devnet.sh` with `ANVIL_PORT`, `DEVNET_DETACH=1` and `DEVNET_NAME=app-e2e-<port>`;
3. serves `dist/` with `vite preview` against that deployment.

`e2e/scenarios.spec.ts` runs in order on that one devnet, with `MockVerifier`:

1. D1 to D4 from the Runs screen, with their outcomes read in Activity and on Details.
2. A stand-in CLEAN: released, and nothing says `Verified`.
3. A stand-in FLAG: held with reason `suspicious`, then the council cancels it.
4. A stand-in CLEAN over the fast-path cap: held with reason `cap`, then the council releases it.
5. No stand-in: `+1 h`, `Escalate`, held with reason `timeout`, `+7 d`, `Finalize`.
6. The wallet menu: switch account, disconnect.
7. Details and Runs open, earlier addresses included; the open Activity panel does not cover the Details picker.

A test fails on any error the page logs. The teardown stops Anvil and the preview server, and deletes `deployments/app-e2e-<port>.json`.

Install the browser once with `pnpm exec playwright install chromium`. Set `E2E_SCREENSHOTS=<dir>` to save screenshots at key points.
