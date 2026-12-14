// The small parts the two screens of depth are built from (a withdrawal's details, the runs); their look is in
// src/ui/legacy.css. A state is a word with a small mark. Yellow is kept for one meaning: verified by proof.
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { formatGas, routeInfo, shortHex, Status } from '../lib/format';
import { explorerUrl } from '../lib/explorer';
import type { WithdrawalRow } from '../lib/feed';
import { no } from '../page/bits';
import { inspectorHref } from '../router';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { useWallet, type WalletAccount } from '../state/wallet';

export type StateKind = 'verified' | 'done' | 'pending' | 'failed' | 'idle' | 'held';

/** A state: its word, and the small mark that repeats it. */
export function State({ kind, children, className, testId, title }: { kind: StateKind; children: ReactNode; className?: string; testId?: string; title?: string }) {
  return (
    <span className={`state${className ? ` ${className}` : ''}`} data-state={kind} data-testid={testId} title={title}>
      {children}
    </span>
  );
}

const LiveCtx = createContext(false);

/** What is inside is about the public chain itself (a recorded run), even when the app shows the sandbox. */
export function LiveLinks({ children }: { children: ReactNode }) {
  return <LiveCtx.Provider value={true}>{children}</LiveCtx.Provider>;
}

/**
 * A link to the chain's explorer when the chain has one; plain content otherwise. A sandbox transaction
 * exists in the tab only, so it never links to an explorer.
 */
export function Explorer({ kind, value, children }: { kind: 'tx' | 'address' | 'block'; value: string; children: ReactNode }) {
  const { cfg } = useApp();
  const live = useContext(LiveCtx);
  const url = cfg.net === 'sandbox' && !live ? undefined : explorerUrl(cfg.deployment.chainId, kind, value);
  if (!url) return <>{children}</>;
  return (
    <a href={url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
      {children}
    </a>
  );
}

export function Hash({ value, keep = 6, testId, kind }: { value: string; keep?: number; testId?: string; kind?: 'tx' | 'address' }) {
  const code = (
    <code className="hash" title={value} data-testid={testId} data-value={value}>
      {shortHex(value, keep)}
    </code>
  );
  return kind ? (
    <Explorer kind={kind} value={value}>
      {code}
    </Explorer>
  ) : (
    code
  );
}

export function Full({ value, testId }: { value: string; testId?: string }) {
  return (
    <code className="hash" data-testid={testId}>
      {value}
    </code>
  );
}

const STATUS_STATE: Record<number, StateKind> = {
  [Status.Pending]: 'pending',
  [Status.Released]: 'done',
  [Status.Locked]: 'held',
  [Status.Cancelled]: 'idle',
};

/** Where a withdrawal stands, in the page's words: Pending, Released (and by whom), Held (and the gate's reason), Cancelled by council. */
export function statusWords(row: Pick<WithdrawalRow, 'status' | 'lock' | 'release'>): { word: string; detail?: string } {
  if (row.status === Status.Locked) return { word: 'Held', detail: row.lock?.reason };
  if (row.status === Status.Released) return { word: row.release?.path === 'council' ? 'Released by council' : row.release?.path === 'timelock' ? 'Released after the lock' : 'Released' };
  if (row.status === Status.Cancelled) return { word: 'Cancelled by council' };
  return { word: 'Pending' };
}

export function StatusState({ row, testId }: { row: Pick<WithdrawalRow, 'status' | 'lock' | 'release'>; testId?: string }) {
  const { word, detail } = statusWords(row);
  return (
    <State kind={STATUS_STATE[row.status] ?? 'idle'} testId={testId}>
      {word}
      {detail && <span className="muted"> {detail}</span>}
    </State>
  );
}

/** How a verdict was accepted. Only a proof-checking route is ever "verified by proof". */
export function RouteState({ route, short = false }: { route: string; short?: boolean }) {
  const info = routeInfo(route);
  const words = info.proofChecked ? 'verified by proof' : 'no proof checked';
  return (
    <State kind={info.proofChecked ? 'verified' : 'idle'} className={info.proofChecked ? 'route-proof' : 'route-mock'} title={`${info.label}. ${info.description}`} testId="route-badge">
      {short ? words : `${info.label}: ${words}`}
    </State>
  );
}

export function IdLink({ id }: { id: bigint }) {
  return (
    <a href={inspectorHref(id)} data-testid={`inspect-${id}`} onClick={(e) => e.stopPropagation()}>
      {no(id)}
    </a>
  );
}

export function Tx({ hash, label }: { hash?: string; label?: string }) {
  const { gas } = useFeed();
  if (!hash) return null;
  const g = gas.get(hash as `0x${string}`);
  return (
    <span>
      {label && <span className="muted">{label} </span>}
      <Hash value={hash} keep={4} kind="tx" />
      {g !== undefined && <span className="muted"> {formatGas(g)} gas</span>}
    </span>
  );
}

/** Where the facts above come from, and under which conditions. Every number on a screen has one. */
export function Note({ children }: { children: ReactNode }) {
  return (
    <p className="note">
      <b>Source</b>
      {children}
    </p>
  );
}

/** The head of a screen: a label, one headline, one sentence, and its actions. */
export function ScreenHead({ name, title, children, tags, actions, titleTestId }: { name: ReactNode; title: ReactNode; children?: ReactNode; tags?: ReactNode; actions?: ReactNode; titleTestId?: string }) {
  return (
    <header className="head">
      <div className="lab">
        {name} {tags}
      </div>
      <div className="row">
        <h1 className="title" data-testid={titleTestId}>
          {title}
        </h1>
        {actions}
      </div>
      {children && <p className="lead">{children}</p>}
    </header>
  );
}

/** A part of a screen: a label over its content. */
export function Block({ label, aside, children, big }: { label: ReactNode; aside?: ReactNode; children: ReactNode; big?: boolean }) {
  return (
    <section className="sec">
      <div className={`sec-head${big ? ' big' : ''}`}>
        <h2>{label}</h2>
        {aside && <span className="lab">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

/** One step down: a title and a fact on the surface, the detail behind it. */
export function More({ title, aside, children, plain, open, testId }: { title: ReactNode; aside?: ReactNode; children: ReactNode; plain?: boolean; open?: boolean; testId?: string }) {
  return (
    <details className={`more${plain ? ' plain' : ''}`} open={open} data-testid={testId}>
      <summary>
        <span>
          <h3>{title}</h3>
          {aside && <span className="lab">{aside}</span>}
        </span>
      </summary>
      <div className="in">{children}</div>
    </details>
  );
}

/** A share shown as a bar: 0 to `max` (basis points), with its value beside it. */
export function Meter({ bps, max = 10_000, label, value }: { bps: number; max?: number; label: string; value: string }) {
  const p = Math.max(0, Math.min(1, bps / max));
  return (
    <span className="meter" title={`${label}: ${value}`}>
      <i aria-hidden="true" style={{ '--p': p } as React.CSSProperties} />
      <span>
        <b className="v">{value}</b> {label}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------- toasts: one line that says what happened

interface Toast {
  id: number;
  text: string;
}

const ToastCtx = createContext<(text: string) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);
  const push = useCallback((text: string) => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-2), { id, text }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      {/* The toasts belong to the two screens of depth (ui/legacy.css). */}
      <div className="legacy toast-host">
        <div className="toasts" role="status" aria-live="polite">
          {toasts.map((t) => (
            <p key={t.id} className="toast">
              {t.text}
            </p>
          ))}
        </div>
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

/**
 * A button that sends something: it runs an async action, says it is busy, and shows the error if it fails.
 * `by` is the wallet account it sends from. With no wallet connected the click opens the connect dialog; with
 * the other account connected it switches account first. `by="none"` is not a wallet action (the chain's clock).
 * When the action resolves to a string, that string is what the toast says.
 */
export function ActionButton({
  label,
  run,
  disabled,
  testId,
  kind,
  done,
  by = 'user',
}: {
  label: string;
  run: () => Promise<unknown>;
  disabled?: boolean;
  testId?: string;
  kind?: 'primary';
  /** What to say once it has been mined. */
  done?: string;
  by?: WalletAccount | 'none';
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { refresh } = useFeed();
  const toast = useToast();
  const wallet = useWallet();
  const needsWallet = by !== 'none' && wallet.available;
  const text = needsWallet && !wallet.connected && kind === 'primary' ? 'Connect wallet' : label;
  return (
    <span className="action">
      <button
        type="button"
        className={`btn small${kind === 'primary' ? ' solid' : ''}`}
        disabled={disabled || busy}
        aria-busy={busy}
        data-testid={testId}
        data-by={by}
        onClick={async (e) => {
          e.stopPropagation();
          if (needsWallet && !wallet.connected) {
            wallet.ask(true);
            return;
          }
          if (needsWallet && wallet.account !== by) {
            wallet.connect(by as WalletAccount);
            toast(by === 'council' ? 'Wallet: council account. Send again.' : 'Wallet: your account. Send again.');
            return;
          }
          setBusy(true);
          setError(undefined);
          try {
            const said = await run();
            if (typeof said === 'string') toast(said);
            else if (done) toast(done);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
            await refresh();
          }
        }}
      >
        {busy ? `${text}...` : text}
      </button>
      {error && (
        <span className="msg" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
