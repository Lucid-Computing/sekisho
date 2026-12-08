import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { formatAmount, formatBps, formatGas, Status, timerOf, timerText, formatTimestamp } from '../lib/format';
import { ActionButton, Hash, IdLink, Note, StatusBadge, VerdictCell } from '../components/common';
import type { WithdrawalRow } from '../lib/feed';

function gasSummary(row: WithdrawalRow, gas: ReadonlyMap<`0x${string}`, bigint>): string {
  const parts: string[] = [];
  const add = (label: string, h?: `0x${string}`) => {
    const g = h ? gas.get(h) : undefined;
    if (g !== undefined) parts.push(`${label} ${formatGas(g)}`);
  };
  add('queue', row.queued.hash);
  add('verdict', row.verdict?.tx.hash);
  if (row.lock && row.lock.tx.hash !== row.verdict?.tx.hash) add('escalate', row.lock.tx.hash);
  if (row.release && row.release.tx.hash !== row.verdict?.tx.hash) add('release', row.release.tx.hash);
  add('cancel', row.cancel?.tx.hash);
  return parts.join(' · ');
}

export function MonitorScreen() {
  const { devnet } = useApp();
  const feed = useFeed();
  const { rows, params, chainTime } = feed;
  return (
    <section>
      <h1>Monitor</h1>
      <p>Every withdrawal the gate has queued, built from the gate's events (Queued, Verdict, Locked, Released, Cancelled).</p>
      {rows.length === 0 ? (
        <p className="muted" data-testid="monitor-empty">
          No withdrawals yet. Post one on the Bridge screen or run a scenario.
        </p>
      ) : (
        <table className="feed" data-testid="monitor-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Amount</th>
              <th>Recipient</th>
              <th>Features at queue time</th>
              <th>Status</th>
              <th>Verdict and route</th>
              <th>Timer</th>
              <th>Gas used</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const tok = feed.token(r.token);
              const t = timerOf(r.status, r.queuedAt, r.lock?.unlockAt, params?.grace, chainTime);
              const f = r.features;
              return (
                <tr key={r.id.toString()} data-testid={`row-${r.id}`} className={`row-${r.status === Status.Locked ? 'locked' : 'other'}`}>
                  <td>
                    <IdLink id={r.id} />
                  </td>
                  <td>
                    {tok ? `${formatAmount(r.amount, tok.decimals)} ${tok.symbol}` : r.amount.toString()}
                  </td>
                  <td>
                    <Hash value={r.recipient} keep={4} />
                  </td>
                  <td className="features">
                    amount {formatBps(f.amountBps)} · 1h {formatBps(f.outflow1hBps)} · 24h {formatBps(f.outflow24hBps)} · count {f.count1h} · new{' '}
                    {f.newRecipient ? 'yes' : 'no'}
                  </td>
                  <td data-testid={`status-${r.id}`}>
                    <StatusBadge status={r.status} />
                    {r.lock && r.status === Status.Locked && <span className="muted"> {r.lock.reason}</span>}
                    {r.release && <span className="muted"> {r.release.path}</span>}
                  </td>
                  <td data-testid={`verdict-${r.id}`}>
                    <VerdictCell v={r.verdict?.v} route={r.verdict?.route} />
                  </td>
                  <td data-testid={`timer-${r.id}`} title={t.deadline !== undefined ? formatTimestamp(t.deadline) : undefined}>
                    {timerText(t)}
                  </td>
                  <td className="gas">{gasSummary(r, feed.gas)}</td>
                  <td>
                    {devnet && t.kind === 'grace' && t.passed && (
                      <ActionButton label="Escalate" testId={`escalate-${r.id}`} run={() => devnet.escalate(r.id)} />
                    )}
                    {devnet && t.kind === 'unlock' && t.passed && (
                      <ActionButton label="Finalize" testId={`finalize-${r.id}`} run={() => devnet.finalize(r.id)} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <Note>
        Features: computed by the gate at queue time, from the Queued event, in percent of the bridge's balance of the token. Status and
        verdict: from the gate's events. Timers: against the chain time of the latest block
        {chainTime !== undefined ? ` (${formatTimestamp(chainTime)})` : ''}, with GRACE {params ? `${params.grace} s` : '...'} and LOCK{' '}
        {params ? `${params.lock} s` : '...'} read from the gate. Gas used: from each transaction's receipt on this chain; on the mock route a verdict's gas has no proof check in it, so it says nothing about the gas of the SP1 route. Escalate and
        finalize are open to anyone; on Anvil the app sends them from Anvil account 0.
      </Note>
    </section>
  );
}
