import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createConfig, http, WagmiProvider, type Config } from 'wagmi';
import { createPublicClient, custom, http as viemHttp, type PublicClient, type Transport } from 'viem';
import { loadRuntimeConfigs, type RuntimeConfig } from './config';
import { Devnet, makeChain } from './devnet/devnet';
import { ANVIL_CHAIN_ID } from './devnet/accounts';
import { chainName } from './lib/explorer';
import { setupOf } from './sandbox/setup';
import type { Sandbox } from './sandbox/boot';
import { presetFor } from './lib/form';
import { storyOf } from './lib/story';
import { AppContext, type AppCtx } from './state/app';
import { proverKey } from './state/prover';
import { sessionKey } from './state/session';
import { FeedProvider } from './state/feed';
import { ScenarioStoreProvider } from './state/scenarioStore';
import { WalletProvider } from './state/wallet';
import { ToastProvider } from './ui/common';
import { App } from './App';
import '@fontsource-variable/geist-mono/wght.css';
import './ui/sekisho.css';
import './ui/legacy.css';

const root = createRoot(document.getElementById('root')!);

function Boot({ title, lead, detail, children }: { title: string; lead: string; detail?: string; children?: React.ReactNode }) {
  return (
    <main className="sk boot">
      <p className="brand">
        Sekisho<i lang="ja">関所</i>
      </p>
      <h1>{title}</h1>
      <p>{lead}</p>
      {detail && <pre>{detail}</pre>}
      {children}
    </main>
  );
}

/** One stack as the app shows it: its chain (the sandbox in the tab, or the public one), and its clients. */
interface World {
  /** Each start of a stack is a new world: the page under it starts over too. */
  id: number;
  stack: string;
  ctx: Pick<AppCtx, 'cfg' | 'pub' | 'live' | 'devnet' | 'sandbox' | 'canSandbox'>;
  wagmi: Config;
  queries: QueryClient;
}

let worldCount = 0;

const sandboxOf = (cfg: RuntimeConfig, anvil: boolean) => !anvil && setupOf(cfg) !== null;

/** Start one stack: replay it in a sandbox when asked and it can be, else read its chain. */
async function makeWorld(base: RuntimeConfig, wantSandbox: boolean): Promise<World> {
  const chain = makeChain(base);
  const anvil = chain.id === ANVIL_CHAIN_ID;
  const live = createPublicClient({ chain, transport: viemHttp(base.rpcUrl), pollingInterval: anvil ? 500 : 4_000 }) as PublicClient;
  const canSandbox = sandboxOf(base, anvil);
  let sandbox: Sandbox | null = null;
  if (wantSandbox && canSandbox) {
    const { bootSandbox } = await import('./sandbox/boot');
    // What the visitor does is kept for this tab only; what was read from the public chain, across visits.
    sandbox = await bootSandbox(base, live, window.localStorage, window.sessionStorage);
    if (sandbox.fresh) {
      // A new sandbox: how far an earlier one's replays went means nothing here.
      try {
        window.sessionStorage.removeItem(proverKey('sandbox', base.deployment.gate));
        window.sessionStorage.removeItem(sessionKey('sandbox', base.deployment.gate));
      } catch {
        // Nothing was kept.
      }
    }
  }
  const cfg: RuntimeConfig = sandbox ? { ...base, net: 'sandbox', startBlock: 0n } : base;
  // A local chain answers at once: poll fast. A public RPC is polled about three times a block.
  const pollingInterval = sandbox ? 1_000 : anvil ? 500 : 4_000;
  const transport: Transport = sandbox ? custom(sandbox.chain) : http(base.rpcUrl);
  const wagmi = createConfig({ chains: [chain], transports: { [chain.id]: transport }, pollingInterval });
  const pub = sandbox ? (createPublicClient({ chain, transport, pollingInterval }) as PublicClient) : live;
  let devnet: Devnet | null = null;
  if (sandbox) {
    const { sandboxSigner } = await import('./sandbox/signer');
    const story = storyOf(base);
    const user = story ? presetFor(base.deployment.gate, story.id)?.recipient : undefined;
    devnet = new Devnet(cfg, pub, sandboxSigner(sandbox.chain, cfg.deployment, user));
  } else if (anvil) {
    devnet = new Devnet(cfg, pub);
  }
  return { id: ++worldCount, stack: base.stack, ctx: { cfg, pub, live, devnet, sandbox, canSandbox }, wagmi, queries: new QueryClient() };
}

/**
 * The app over every stack: one is shown, the others are started in the background, and the widget's choice
 * switches between them on the same page. Each keeps its own chain, so what was done in one is there again
 * when the visitor comes back to it.
 */
function Root({ first, configs, wantSandbox }: { first: World; configs: RuntimeConfig[]; wantSandbox: boolean }) {
  const [world, setWorld] = useState(first);
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const worlds = useRef(new Map<string, Promise<World>>([[first.stack, Promise.resolve(first)]]));
  const load = useCallback(
    (stack: string) => {
      let w = worlds.current.get(stack);
      if (!w) {
        const base = configs.find((c) => c.stack === stack);
        if (!base) return Promise.reject(new Error(`no stack ${stack}`));
        w = makeWorld(base, wantSandbox);
        worlds.current.set(stack, w);
        w.catch(() => worlds.current.delete(stack));
      }
      return w;
    },
    [configs, wantSandbox],
  );
  // The other stacks start once the first is shown, one after the other.
  useEffect(() => {
    let off = false;
    void (async () => {
      for (const c of configs) {
        if (off) return;
        if (c.stack !== first.stack) await load(c.stack).catch(() => undefined);
      }
    })();
    return () => {
      off = true;
    };
  }, [configs, first.stack, load]);
  const switchStack = useCallback(
    (stack: string) => {
      if (stack === world.stack || switching) return;
      setSwitching(stack);
      setSwitchError(null);
      load(stack)
        .then((w) => {
          setWorld(w);
          const q = new URLSearchParams(window.location.search);
          q.set('stack', stack);
          window.history.replaceState(null, '', `${window.location.pathname}?${q.toString()}#/`);
        })
        .catch((err: unknown) => setSwitchError(err instanceof Error ? err.message : String(err)))
        .finally(() => setSwitching(null));
    },
    [world.stack, switching, load],
  );
  const restartStack = useCallback(
    (stack: string) => {
      if (switching) return;
      setSwitching(stack);
      setSwitchError(null);
      const old = worlds.current.get(stack);
      worlds.current.delete(stack);
      void (old ?? Promise.resolve(null))
        .then((w) => w?.ctx.sandbox?.reset())
        .catch(() => undefined)
        .then(() => load(stack))
        .then((w) => setWorld((cur) => (cur.stack === stack ? w : cur)))
        .catch((err: unknown) => setSwitchError(err instanceof Error ? err.message : String(err)))
        .finally(() => setSwitching(null));
    },
    [switching, load],
  );
  const stories = useMemo(() => configs.map(storyOf).filter((x) => x !== null), [configs]);
  const ctx: AppCtx = { ...world.ctx, stories, switchStack, restartStack, switching, switchError };
  return (
    <StrictMode>
      <WagmiProvider key={world.id} config={world.wagmi}>
        <QueryClientProvider client={world.queries}>
          <AppContext.Provider value={ctx}>
            <FeedProvider>
              <ScenarioStoreProvider>
                <WalletProvider>
                  <ToastProvider>
                    <App />
                  </ToastProvider>
                </WalletProvider>
              </ScenarioStoreProvider>
            </FeedProvider>
          </AppContext.Provider>
        </QueryClientProvider>
      </WagmiProvider>
    </StrictMode>
  );
}

async function boot() {
  let configs: RuntimeConfig[];
  let base: RuntimeConfig;
  try {
    ({ all: configs, picked: base } = await loadRuntimeConfigs());
  } catch (err) {
    root.render(
      <Boot title="No deployment found" lead="Could not load a deployment config." detail={err instanceof Error ? err.message : String(err)}>
        <p>
          Run <code>make devnet</code> to deploy locally, then reload.
        </p>
      </Boot>,
    );
    return;
  }

  const chain = makeChain(base);
  // A stack with a recorded deployment opens as a sandbox, a copy of it in the tab with a demo wallet: the only
  // mode offered. The public chain itself is not shown. Only the Anvil devnet is read and written directly.
  const wantSandbox = true;
  const q = new URLSearchParams(window.location.search);
  if (q.has('net')) {
    q.delete('net');
    window.history.replaceState(null, '', `${window.location.pathname}?${q.toString()}${window.location.hash}`);
  }
  if (wantSandbox && sandboxOf(base, chain.id === ANVIL_CHAIN_ID)) root.render(<Boot title="Booting sandbox…" lead={`Replaying ${chainName(chain.id)} contracts locally.`} />);
  let first: World;
  try {
    first = await makeWorld(base, wantSandbox);
  } catch (err) {
    root.render(
      <Boot title="Sandbox failed to start" lead={`Could not read ${chainName(chain.id)} deployment transactions.`} detail={err instanceof Error ? err.message : String(err)}>
        <p>Reload to retry.</p>
      </Boot>,
    );
    return;
  }
  root.render(<Root first={first} configs={configs} wantSandbox={wantSandbox} />);
}

void boot();
