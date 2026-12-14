// The top bar: the name, the place (sandbox or public chain, and the stack), Reset, the chain's clock with
// its skips, Activity with its count, Runs, and the wallet.
import { useEffect, useState } from 'react';
import { useActions } from '../state/actions';
import { useApp } from '../state/app';
import { useChainNow } from '../state/clock';
import { useFeed } from '../state/feed';
import { NetMenu, resetSandbox, WalletButton } from '../ui/Wallet';
import { Activity } from './Activity';
import { useTopBarHeight } from './barHeight';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function Clock() {
  const now = useChainNow();
  if (now === undefined) return <span className="clock" />;
  const d = new Date(Number(now) * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    <span className="clock" data-testid="clock" data-time={now.toString()} title="The chain's clock: the time the next block would carry.">
      <span className="day">
        {d.getUTCDate()} {MONTHS[d.getUTCMonth()]}{' '}
      </span>
      {p(d.getUTCHours())}:{p(d.getUTCMinutes())}:{p(d.getUTCSeconds())} UTC
    </span>
  );
}

export function TopBar() {
  const app = useApp();
  const { devnet, sandbox } = app;
  const feed = useFeed();
  const actions = useActions();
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
  const skip = (seconds: bigint) => void actions.run('clock', () => devnet!.advanceTime(seconds));
  const count = feed.rows.length;
  return (
    <>
      <header className="sk top">
        <a className="brand" href="#/" aria-label="Sekisho">
          Sekisho<i lang="ja">関所</i>
        </a>
        <NetMenu />
        {sandbox && (
          <button type="button" className="tbtn plain" onClick={() => resetSandbox(app)} data-testid="reset" title="Forget what was done here and start again from the deployment.">
            Reset
          </button>
        )}
        <span className="tsp" />
        <div className="time">
          <span className="cap dim">Time</span>
          <Clock />
          {devnet && (
            <>
              <button type="button" className="tbtn" disabled={actions.busy !== null} onClick={() => skip(3_600n)} data-testid="skip-1h">
                +1 h
              </button>
              <button type="button" className="tbtn" disabled={actions.busy !== null} onClick={() => skip(604_800n)} data-testid="skip-7d">
                +7 d
              </button>
            </>
          )}
        </div>
        <button type="button" id="activity-toggle" className={`tbtn act${count ? ' some' : ''}${open ? ' on' : ''}`} aria-expanded={open} aria-controls="activity" onClick={() => setOpen((o) => !o)} data-testid="activity-toggle">
          Activity<b data-testid="activity-count">{count}</b>
        </button>
        <a className="tbtn plain runs" href="#/runs" data-testid="nav-runs">
          Runs
        </a>
        <WalletButton />
      </header>
      {open && <Activity />}
      {feed.error && (
        <div className="sk strip" role="alert" title={feed.error}>
          <b>Chain read failed</b>
          {feed.error.split('\n')[0].slice(0, 220)}
        </div>
      )}
    </>
  );
}
