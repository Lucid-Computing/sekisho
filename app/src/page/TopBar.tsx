// The top bar: brand, network badge, Reset, Activity, Runs, and wallet.
import { useEffect, useState } from 'react';
import { useRoute } from '../router';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { NetMenu, resetSandbox, WalletButton } from '../ui/Wallet';
import { Activity } from './Activity';
import { useTopBarHeight } from './barHeight';

export function TopBar() {
  const app = useApp();
  const { sandbox } = app;
  const feed = useFeed();
  const route = useRoute();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !(e.target as HTMLElement).closest?.('#activity, #activity-toggle') && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  // Following a link closes the panel: it never stays open over the screen it led to.
  useEffect(() => {
    const close = () => setOpen(false);
    window.addEventListener('hashchange', close);
    return () => window.removeEventListener('hashchange', close);
  }, []);
  // The Activity panel and the strip stand under the bar, one row high or two.
  const height = useTopBarHeight();
  useEffect(() => document.documentElement.style.setProperty('--toph', `${height}px`), [height]);
  const count = feed.rows.length;
  return (
    <>
      <header className="sk top">
        <a className="brand" href="#/" aria-label="Sekisho">
          Sekisho<i lang="ja">関所</i>
        </a>
        <NetMenu />
        <span className="tsep" aria-hidden="true" />
        <a className={`tbtn plain${route.screen === 'about' ? ' on' : ''}`} href="#/about" aria-current={route.screen === 'about' ? 'page' : undefined} data-testid="nav-about">
          About
        </a>
        <a className={`tbtn plain runs${route.screen === 'runs' ? ' on' : ''}`} href="#/runs" aria-current={route.screen === 'runs' ? 'page' : undefined} data-testid="nav-runs">
          Runs
        </a>
        <span className="tsp" />
        {sandbox && (
          <button type="button" className="tbtn plain" onClick={() => resetSandbox(app)} data-testid="reset" title="Reset sandbox">
            Reset
          </button>
        )}
        <button type="button" id="activity-toggle" className={`tbtn act${count ? ' some' : ''}${open ? ' on' : ''}`} aria-expanded={open} aria-controls="activity" onClick={() => setOpen((o) => !o)} data-testid="activity-toggle">
          Activity<b data-testid="activity-count">{count}</b>
        </button>
        <WalletButton />
      </header>
      {open && <Activity />}
      {feed.error && (
        <div className="sk strip" role="alert" title={feed.error}>
          <b>RPC error</b>
          {feed.error.split('\n')[0].slice(0, 220)}
        </div>
      )}
    </>
  );
}
