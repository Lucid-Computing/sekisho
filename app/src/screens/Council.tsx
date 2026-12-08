import { useReadContract, useReadContracts } from 'wagmi';
import { sekishoConfigAbi } from '../generated/abis';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { formatAmount, formatDuration, formatTimestamp, Status, timerOf, timerText } from '../lib/format';
import { ActionButton, Hash, IdLink, Note, StatusBadge, VerdictCell } from '../components/common';
import { EpochFields, type EpochView } from '../components/EpochTable';
import { ROLE_LABELS } from '../devnet/accounts';

function ConfigSection() {
  const { cfg } = useApp();
  const feed = useFeed();
  const d = cfg.deployment;
  const blockNumber = feed.blockNumber;
  const enabled = blockNumber !== undefined;
  const { data: current } = useReadContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'currentEpoch', blockNumber, query: { enabled } });
  const { data: pending } = useReadContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'pendingConfig', blockNumber, query: { enabled } });
  const { data: delay } = useReadContract({ address: d.config, abi: sekishoConfigAbi, functionName: 'CONFIG_DELAY', query: { enabled } });
  const count = current === undefined ? 0 : Number(current) + 1;
  const { data: epochs } = useReadContracts({
    contracts: Array.from({ length: count }, (_, i) => ({ address: d.config, abi: sekishoConfigAbi, functionName: 'epoch', args: [BigInt(i)] }) as const),
    blockNumber,
    query: { enabled: enabled && count > 0 },
  });
  const [pendingCfg, activatesAt] = pending ?? [undefined, 0n];
  return (
    <>
      <h2>Configuration</h2>
      <p>
        Model, configuration files, codec and verifier are pinned per epoch. A change takes effect only after CONFIG_DELAY
        {delay !== undefined ? ` (${delay} s)` : ''}, and a withdrawal keeps the epoch it was queued under.
      </p>
      <h3>Pending change</h3>
      {activatesAt === 0n || pendingCfg === undefined ? (
        <p data-testid="pending-config">None pending.</p>
      ) : (
        <div data-testid="pending-config">
          <p>
            Proposed epoch {count}, can be applied from {formatTimestamp(activatesAt)}
            {feed.chainTime !== undefined && activatesAt > feed.chainTime ? ` (in ${formatDuration(activatesAt - feed.chainTime)})` : ''}.
          </p>
          <EpochFields e={pendingCfg as EpochView} />
        </div>
      )}
      <h3>Epochs</h3>
      {(epochs ?? []).map((r, i) =>
        r.status === 'success' ? (
          <details key={i} open={i === count - 1}>
            <summary>
              Epoch {i}
              {i === count - 1 ? ' (current)' : ''}
            </summary>
            <EpochFields e={r.result as EpochView} />
          </details>
        ) : null,
      )}
    </>
  );
}

export function CouncilScreen() {
  const { devnet } = useApp();
  const feed = useFeed();
  const council = feed.params?.council;
  const devCouncil = devnet?.account('council').address;
  const canAct = !!devnet && !!council && devCouncil?.toLowerCase() === council.toLowerCase();
  const open = feed.rows.filter((r) => r.status === Status.Locked || r.status === Status.Pending);
  return (
    <section>
      <h1>Council</h1>
      <p>
        The council can cancel a pending or locked withdrawal (funds stay in the bridge), or release a locked one early. Council:{' '}
        {council ? <Hash value={council} /> : '...'}
        {canAct ? ` (${ROLE_LABELS.council}, used by this app on Anvil)` : ''}.
      </p>
      {!canAct && <p className="muted">Council actions from the browser need the Anvil devnet with Anvil account 1 as the council.</p>}
      {open.length === 0 ? (
        <p className="muted" data-testid="council-empty">
          No pending or locked withdrawals.
        </p>
      ) : (
        <table data-testid="council-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Verdict</th>
              <th>Lock</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {open.map((r) => {
              const tok = feed.token(r.token);
              const t = timerOf(r.status, r.queuedAt, r.lock?.unlockAt, feed.params?.grace, feed.chainTime);
              return (
                <tr key={r.id.toString()} data-testid={`council-row-${r.id}`}>
                  <td>
                    <IdLink id={r.id} />
                  </td>
                  <td>{tok ? `${formatAmount(r.amount, tok.decimals)} ${tok.symbol}` : r.amount.toString()}</td>
                  <td>
                    <StatusBadge status={r.status} />
                  </td>
                  <td>
                    <VerdictCell v={r.verdict?.v} route={r.verdict?.route} />
                  </td>
                  <td>
                    {r.lock ? `${r.lock.reason}; until ${formatTimestamp(r.lock.unlockAt)}` : ''}
                    <div className="muted">{timerText(t)}</div>
                  </td>
                  <td>
                    {canAct && (
                      <>
                        <ActionButton label="Cancel" kind="danger" testId={`cancel-${r.id}`} run={() => devnet!.cancel(r.id)} />
                        {r.status === Status.Locked && (
                          <ActionButton label="Release early" testId={`release-${r.id}`} run={() => devnet!.releaseEarly(r.id)} />
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <Note>Status and lock times from the gate's events; times are UTC from block timestamps.</Note>
      <ConfigSection />
    </section>
  );
}
