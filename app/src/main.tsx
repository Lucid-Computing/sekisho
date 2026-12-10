import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createConfig, http, WagmiProvider } from 'wagmi';
import { createPublicClient, http as viemHttp, type PublicClient } from 'viem';
import { loadRuntimeConfig } from './config';
import { Devnet, makeChain } from './devnet/devnet';
import { ANVIL_CHAIN_ID } from './devnet/accounts';
import { AppContext } from './state/app';
import { FeedProvider } from './state/feed';
import { ScenarioStoreProvider } from './state/scenarioStore';
import { App } from './App';
import './styles.css';

const root = createRoot(document.getElementById('root')!);

async function boot() {
  try {
    const cfg = await loadRuntimeConfig();
    const chain = makeChain(cfg);
    // Anvil mines on demand; a public RPC rate-limits, and Sepolia makes a block every 12 s.
    const pollingInterval = chain.id === ANVIL_CHAIN_ID ? 500 : 12_000;
    const wagmiConfig = createConfig({
      chains: [chain],
      transports: { [chain.id]: http(cfg.rpcUrl) },
      pollingInterval,
    });
    const pub = createPublicClient({ chain, transport: viemHttp(cfg.rpcUrl), pollingInterval }) as PublicClient;
    const devnet = chain.id === ANVIL_CHAIN_ID ? new Devnet(cfg, pub) : null;
    const queryClient = new QueryClient();
    root.render(
      <StrictMode>
        <WagmiProvider config={wagmiConfig}>
          <QueryClientProvider client={queryClient}>
            <AppContext.Provider value={{ cfg, pub, devnet }}>
              <FeedProvider>
                <ScenarioStoreProvider>
                  <App />
                </ScenarioStoreProvider>
              </FeedProvider>
            </AppContext.Provider>
          </QueryClientProvider>
        </WagmiProvider>
      </StrictMode>,
    );
  } catch (err) {
    root.render(
      <main className="boot-error">
        <h1>Sekisho</h1>
        <p>The app could not load its deployment.</p>
        <pre>{err instanceof Error ? err.message : String(err)}</pre>
        <p>
          Start a devnet with <code>make devnet</code> (it writes <code>deployments/anvil.json</code>), then reload.
        </p>
      </main>,
    );
  }
}

void boot();
