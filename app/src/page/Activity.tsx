// Activity: every withdrawal at the gate, newest first, with its number, amount, word and state, a link to
// its details, and what the gate allows now: the council's cancel and release, escalate and finalize when due.
import { allowedOf, verifiedByProof } from '../lib/flow';
import type { WithdrawalRow } from '../lib/feed';
import { formatAmount, routeInfo, Status } from '../lib/format';
import { inspectorHref } from '../router';
import { palette } from '../stage/palette';
import { useActions } from '../state/actions';
import { useBlockTime } from '../state/clock';
import { useFeed } from '../state/feed';
import { useProver, type ProverState } from '../state/prover';
import { useWallet } from '../state/wallet';
import { shortAddr } from '../ui/Wallet';
import { no, Word } from './bits';
import { useRowOps } from './ops';

/** Where a withdrawal stands, in a few words. A pending one says how far its replay went in this visit. */
function StateOf({ row, replay, sending }: { row: WithdrawalRow; replay: ProverState; sending: boolean }) {
  if (row.status === Status.Cancelled)
    return (
      <>
        <span className="box" />
        <span className="br">Cancelled</span>
      </>
    );
  if (row.status === Status.Locked)
    return (
      <>
        <i className="mk h" />
        <span className="rd">Held</span>
        <small>{row.lock?.reason}</small>
      </>
    );
  if (row.status === Status.Released) {
    const path = row.release?.path;
    return (
      <>
        <span className="box f br" />
        <span className="br">{path === 'council' ? 'Released (council)' : path === 'timelock' ? 'Finalized' : 'Released'}</span>
      </>
    );
  }
  if (sending) return <>Verifying</>;
  if (replay.proved)
    return (
      <>
        <i className="mk br" />
        <span className="br">Proved</span>
      </>
    );
  if (replay.proving) return <>Proving</>;
  if (replay.word !== undefined) return <>Unproved</>;
  return <>{replay.sent ? 'Pending' : 'Queued'}</>;
}

export function Activity() {
  const feed = useFeed();
  const prover = useProver();
  const actions = useActions();
  const ops = useRowOps();
  const wallet = useWallet();
  const now = useBlockTime();
  const council = feed.params?.council;
  const isCouncil = wallet.connected && wallet.account === 'council';
  const mock = feed.params !== undefined && !routeInfo(feed.params.currentRoute).proofChecked;
  const busy = actions.busy !== null;
  return (
    <div className="sk actp" id="activity" data-testid="activity">
      {feed.rows.length === 0 && <div className="rnone">No withdrawals yet</div>}
      {feed.rows.map((row) => {
        const tok = feed.token(row.token);
        const replay = prover.of(row.id);
        const pal = palette(feed.params ? row.features.amountBps / feed.params.fastCapBps : 0);
        const allowed = allowedOf(row, now, feed.params?.grace);
        const key = `row:${row.id.toString()}`;
        // The replayed word is shown before the gate has it, for a pending withdrawal only.
        const word = row.verdict?.v ?? (row.status === Status.Pending ? replay.word : undefined);
        const err = actions.errors[key];
        return (
          <div className="arow" key={row.id.toString()} data-testid={`arow-${row.id}`} data-status={row.status}>
            <a className="lnk n" href={inspectorHref(row.id)} title="Details">
              {no(row.id)}
            </a>
            <span className="a">
              <i className="sw" style={{ background: `linear-gradient(135deg,${pal[0]},${pal[2]} 50%,${pal[4]})` }} />
              {formatAmount(row.amount, tok?.decimals ?? 18)} {tok?.symbol ?? ''}
            </span>
            <span className="wd" title={row.verdict && !verifiedByProof(row) ? `Route ${row.verdict.route} · no proof checked` : mock && word !== undefined ? 'Mock verdict · no model ran' : undefined}>
              {word !== undefined && <Word v={word} />}
            </span>
            <span className="stt">
              <StateOf row={row} replay={replay} sending={actions.busy === key && row.status === Status.Pending && replay.word !== undefined && !allowed.escalate} />
            </span>
            <a className="lnk dt" href={inspectorHref(row.id)} data-testid={`details-${row.id}`}>
              Details
            </a>
            {ops.available && council && (allowed.cancel || allowed.releaseEarly) && (
              <div className="cn">
                {isCouncil ? (
                  <>
                    <button type="button" className="btn" disabled={busy} onClick={() => void ops.cancel(row.id)} data-testid={`cancel-${row.id}`}>
                      ← Cancel
                    </button>
                    <span>
                      <b className="cap">Council</b>
                      {shortAddr(council)}
                    </span>
                    {allowed.releaseEarly ? (
                      <button type="button" className="btn" disabled={busy} onClick={() => void ops.release(row.id)} data-testid={`release-${row.id}`}>
                        Release →
                      </button>
                    ) : (
                      <span className="sp" />
                    )}
                  </>
                ) : (
                  <>
                    <span>
                      <b className="cap">Council</b>
                      {shortAddr(council)}
                    </span>
                    <button type="button" className="btn" disabled={busy} onClick={() => wallet.connect('council')} data-testid={`switch-council-${row.id}`}>
                      Switch to council
                    </button>
                  </>
                )}
              </div>
            )}
            {ops.available && (allowed.escalate || allowed.finalize) && (
              <div className="any">
                <span>{allowed.escalate ? 'Grace ended' : 'Unlocked'}</span>
                {allowed.escalate ? (
                  <button type="button" className="btn" disabled={busy} onClick={() => void ops.escalate(row.id)} data-testid={`escalate-${row.id}`}>
                    Escalate
                  </button>
                ) : (
                  <button type="button" className="btn" disabled={busy} onClick={() => void ops.finalize(row.id)} data-testid={`finalize-${row.id}`}>
                    Finalize
                  </button>
                )}
              </div>
            )}
            {err && (
              <div className="err" role="alert">
                {err}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
