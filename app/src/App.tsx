import { useApp } from './state/app';
import { useFeed } from './state/feed';
import { useRoute } from './router';
import { routeInfo, formatTimestamp } from './lib/format';
import { Hash } from './components/common';
import { BridgeScreen } from './screens/Bridge';
import { MonitorScreen } from './screens/Monitor';
import { CouncilScreen } from './screens/Council';
import { InspectorScreen } from './screens/Inspector';
import { ScenariosScreen } from './screens/Scenarios';

const TABS = [
  ['bridge', 'Bridge'],
  ['monitor', 'Monitor'],
  ['council', 'Council'],
  ['inspector', 'Inspector'],
  ['scenarios', 'Scenarios'],
] as const;

export function App() {
  const route = useRoute();
  const { cfg } = useApp();
  const feed = useFeed();
  const routeLabel = feed.params?.currentRoute;
  const mock = routeLabel !== undefined && !routeInfo(routeLabel).proofChecked;
  return (
    <div className="app">
      <header>
        <div className="brand">
          <strong>Sekisho</strong>
          <span className="muted"> proof-gated bridge withdrawals, demo</span>
        </div>
        <nav>
          {TABS.map(([key, label]) => (
            <a key={key} href={`#/${key}`} className={route.screen === key ? 'active' : ''} data-testid={`nav-${key}`}>
              {label}
            </a>
          ))}
        </nav>
        <div className="chain" data-testid="chain-info">
          chain {cfg.deployment.chainId} · block {feed.blockNumber?.toString() ?? '...'} ·{' '}
          {feed.chainTime !== undefined ? formatTimestamp(feed.chainTime) : '...'} · gate <Hash value={cfg.deployment.gate} keep={4} />
        </div>
      </header>
      {mock && (
        <div className="banner mock" data-testid="mock-banner">
          Verifier route: <strong>{routeLabel}</strong>. This deployment uses MockVerifier. Verdicts here are set by the demo
          and are <strong>not verified by proof</strong>.
        </div>
      )}
      {feed.error && (
        <div className="banner error" role="alert">
          Chain read failed: {feed.error}
        </div>
      )}
      <main>
        {route.screen === 'bridge' && <BridgeScreen />}
        {route.screen === 'monitor' && <MonitorScreen />}
        {route.screen === 'council' && <CouncilScreen />}
        {route.screen === 'inspector' && <InspectorScreen id={route.id} />}
        {route.screen === 'scenarios' && <ScenariosScreen />}
      </main>
      <footer className="muted">
        Deployment read from {cfg.deploymentSource || 'the runtime config'} · RPC {cfg.rpcUrl}. A demonstration of a binding, not a
        security product.
      </footer>
    </div>
  );
}
