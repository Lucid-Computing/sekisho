// Step 4, Gate: the gate checks the proof, and the outcome is the chain's. The ticks and Verified appear only
// once the verdict transaction has succeeded, and only on a route that checks a proof. A refusal is shown as
// refused, and nothing moves. A held withdrawal shows its countdown, the gate's reason, and the council's two
// actions in the council's own frame.
import { allowedOf, outcomeOf, verifiedByProof } from '../lib/flow';
import { formatAmount, Status } from '../lib/format';
import { inspectorHref } from '../router';
import { useFeed } from '../state/feed';
import { useWallet } from '../state/wallet';
import { shortAddr } from '../ui/Wallet';
import { countdown, MODEL_NAME, no, Tick, Word } from './bits';
import { usePage } from './model';
import { useRowOps } from './ops';

export function StepGate() {
  const m = usePage();
  const feed = useFeed();
  const ops = useRowOps();
  const wallet = useWallet();
  const { row, gate } = m;
  if (!row) return null;
  const isCouncil = wallet.connected && wallet.account === 'council';

  const amount = `${formatAmount(row.amount, m.decimals)} ${m.symbol}`;
  const verified = verifiedByProof(row);
  // The gate has verified, but the check list has not started to play: it still reads as being checked.
  const waiting = m.reveal === 'wait';
  const ticked = verified && !waiting;
  const playing = m.reveal === 'ticks';
  const word = row.verdict?.v ?? (gate ? m.replay.word : undefined);
  const out = outcomeOf(row);
  const toWallet = m.userWallet !== undefined && row.recipient.toLowerCase() === m.userWallet.toLowerCase();
  const to = toWallet ? 'wallet' : shortAddr(row.recipient);
  const allowed = allowedOf(row, m.blockTime, feed.params?.grace);
  const council = feed.params?.council;
  const mockRoute = row.verdict ? !verified : m.mode === 'mock';
  const checking = <span className="br blink chk">{mockRoute ? 'Submitting…' : 'Checking proof'}</span>;

  let status: React.ReactNode;
  if (gate === 'sending' || waiting) status = checking;
  else if (gate === 'refused') status = <span className="rd plain">{m.error ?? 'Reverted: ProofRejected'}</span>;
  else if (verified)
    status = (
      <>
        {playing && checking}
        <span className="yl res" data-testid="verified">
          <i className="mk v" />
          Verified
        </span>
      </>
    );
  else if (row.verdict) status = <span className="dim plain res">Accepted on {row.verdict.route} (no proof checked)</span>;
  else if (row.lock?.reason === 'timeout') status = <span className="dim plain">Timed out, escalated</span>;
  else status = <span className="dim plain">No verdict</span>;

  return (
    <div className="gvw" data-testid="gate">
      <div className={`gcd${ticked ? ' ver' : ''}${playing ? ' live' : ''}${playing && m.solo ? ' solo' : ''}`}>
        <div className="gt cap">
          <span>Proof check</span>
          <a className="lnk" href={inspectorHref(row.id)} data-testid="details">
            Details
          </a>
        </div>
        <div className={`gr${ticked ? ' ok' : ''}`}>
          <Tick />
          <span className="k">Model</span>
          <span className="v">{mockRoute ? 'None (mock)' : MODEL_NAME}</span>
        </div>
        <div className={`gr${ticked ? ' ok' : ''}`}>
          <Tick />
          <span className="k">Message</span>
          <span className="v">
            {no(row.id)} · {amount}
          </span>
        </div>
        <div className={`gr${ticked ? ' ok' : ''}`}>
          <Tick />
          <span className="k">Verdict</span>
          <span className="v">{word !== undefined ? <Word v={word} /> : 'None'}</span>
        </div>
        <div className="gv">{status}</div>
      </div>
      <div className="endl" data-testid="outcome">
        {!m.outcomeHeld && out.kind === 'released' && (
          <span>
            <span className="box f" />
            {out.path === 'council' ? `Released by council (${amount} to ${to})` : out.path === 'timelock' ? `Finalized: ${amount} to ${to}` : `Released ${amount} to ${to}`}
          </span>
        )}
        {!m.outcomeHeld && out.kind === 'held' && (
          <>
            <span className="rd helds">
              <i className="mk h" />
              Held{' '}
              {m.timer.kind === 'unlock' && !m.timer.passed && <span className="tm">{countdown(m.timer.left)}</span>}
              {m.timer.kind === 'unlock' && m.timer.passed && 'unlocked'}
              {m.canSend && m.timer.kind === 'unlock' && !m.timer.passed && (
                <button type="button" className="sbtn" disabled={m.busy} onClick={() => void m.skipWait()} data-testid="skip-7d">
                  +7 d
                </button>
              )}
            </span>
            <span className="why" data-testid="reason">
              <small>reason</small>
              {out.reason}
            </span>
          </>
        )}
        {!m.outcomeHeld && out.kind === 'cancelled' && (
          <span>
            <span className="box" />
            Cancelled ({amount} stays in the vault)
          </span>
        )}
      </div>
      {!m.outcomeHeld && row.status === Status.Locked && council && ops.available && (
        <div className="cnc" data-testid="council">
          <span className="who">
            <b className="cap">Council</b>
            {shortAddr(council)}
          </span>
          {isCouncil ? (
            <>
              <button type="button" className="btn" disabled={m.busy} onClick={() => void m.councilCancel()} data-testid="council-cancel">
                ← Cancel
              </button>
              <button type="button" className="btn" disabled={m.busy} onClick={() => void m.councilRelease()} data-testid="council-release">
                Release →
              </button>
            </>
          ) : (
            <button type="button" className="btn" disabled={m.busy} onClick={() => wallet.connect('council')} data-testid="switch-council">
              Switch to council
            </button>
          )}
        </div>
      )}
      {!m.outcomeHeld && allowed.finalize && ops.available && (
        <div className="anyone">
          <span>Lock ended</span>
          <button type="button" className="btn" disabled={m.busy} onClick={() => void m.finalize()} data-testid="finalize">
            Finalize
          </button>
        </div>
      )}
    </div>
  );
}
