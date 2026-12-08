import { useState, type ReactNode } from 'react';
import { routeInfo, shortHex, statusName, verdictName, promptWord, formatGas } from '../lib/format';
import { inspectorHref } from '../router';
import { useFeed } from '../state/feed';

export function Hash({ value, keep = 6, testId }: { value: string; keep?: number; testId?: string }) {
  return (
    <code className="hash" title={value} data-testid={testId} data-value={value}>
      {shortHex(value, keep)}
    </code>
  );
}

export function Full({ value, testId }: { value: string; testId?: string }) {
  return (
    <code className="hash full" data-testid={testId}>
      {value}
    </code>
  );
}

export function StatusBadge({ status }: { status: number }) {
  const name = statusName(status);
  return <span className={`badge status-${name.toLowerCase()}`}>{name}</span>;
}

export function RouteBadge({ route }: { route: string }) {
  const info = routeInfo(route);
  return (
    <span className={`badge ${info.proofChecked ? 'route-proof' : 'route-mock'}`} title={info.description} data-testid="route-badge">
      {info.proofChecked ? `${info.label}: verified by proof` : `${info.label}: no proof checked`}
    </span>
  );
}

export function VerdictCell({ v, route }: { v?: number; route?: string }) {
  if (v === undefined) return <span className="muted">none yet</span>;
  return (
    <span>
      <span className={`badge verdict-${verdictName(v).toLowerCase()}`}>
        {verdictName(v)} ({promptWord(v)})
      </span>{' '}
      {route !== undefined && <RouteBadge route={route} />}
    </span>
  );
}

export function IdLink({ id }: { id: bigint }) {
  return (
    <a href={inspectorHref(id)} data-testid={`inspect-${id}`}>
      #{id.toString()}
    </a>
  );
}

export function Tx({ hash, label }: { hash?: string; label?: string }) {
  const { gas } = useFeed();
  if (!hash) return null;
  const g = gas.get(hash as `0x${string}`);
  return (
    <span className="tx">
      {label && <span className="muted">{label} </span>}
      <Hash value={hash} keep={4} />
      {g !== undefined && <span className="muted"> {formatGas(g)} gas</span>}
    </span>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="note">{children}</p>;
}

/** A button that runs an async action, shows busy state and the error if it fails. */
export function ActionButton({
  label,
  run,
  disabled,
  testId,
  kind,
}: {
  label: string;
  run: () => Promise<unknown>;
  disabled?: boolean;
  testId?: string;
  kind?: 'danger' | 'primary';
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { refresh } = useFeed();
  return (
    <span className="action">
      <button
        className={kind}
        disabled={disabled || busy}
        data-testid={testId}
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            await run();
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
            await refresh();
          }
        }}
      >
        {busy ? `${label}...` : label}
      </button>
      {error && <span className="error" role="alert">{error}</span>}
    </span>
  );
}
