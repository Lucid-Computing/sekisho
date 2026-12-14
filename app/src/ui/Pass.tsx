// One withdrawal as a line, at the top of its details page: the request the model read as a small square,
// the amount, its share of the vault, the word of the verdict, what the gate did, and the seal.
// The seal is yellow only when the gate acted on a verdict that was verified by proof.
import type { ReactNode } from 'react';
import { useFeed } from '../state/feed';
import { useRequestTokens } from '../state/request';
import { formatAmount, formatBps, formatTimestamp, promptWord, routeInfo, Status, timerOf, timerText, Verdict, type Timer } from '../lib/format';
import type { WithdrawalRow } from '../lib/feed';
import { TEMPLATE } from '../lib/template';
import { no } from '../page/bits';
import { Hash, Meter, RouteState, StatusState } from './common';
import { RequestThumb } from './RequestSquare';

export type SealKind = 'pass' | 'hold' | 'wait' | 'void';

const GLYPH: Record<SealKind, string> = { pass: '通', hold: '止', wait: '', void: '' };
const WORD: Record<SealKind, string> = { pass: 'passed', hold: 'held', wait: 'awaiting a verdict', void: 'void' };

/**
 * A seal. 通 (pass) or 止 (stop), each said in words for a reader who cannot see it. `proof`: the gate acted on
 * a verdict verified by proof, so the seal is yellow; otherwise it is an outline.
 */
export function Seal({ kind, proof = false, now, children }: { kind: SealKind; proof?: boolean; now?: boolean; children?: ReactNode }) {
  const label = kind === 'wait' || kind === 'void' ? `Seal: ${WORD[kind]}` : `Seal: ${WORD[kind]}, ${proof ? 'verified by proof' : 'no proof behind it'}`;
  return (
    <span className={`seal${now ? ' now' : ''}`} data-kind={kind} data-proof={proof} role="img" aria-label={label} lang={GLYPH[kind] ? 'ja' : undefined}>
      {children !== undefined ? <span>{children}</span> : GLYPH[kind]}
    </span>
  );
}

/** Which seal a withdrawal carries, and whether a verified proof put it there. */
export function sealOf(row: WithdrawalRow): { kind: SealKind; proof: boolean } {
  const proved = row.verdict !== undefined && routeInfo(row.verdict.route).proofChecked;
  if (row.status === Status.Released) return { kind: 'pass', proof: proved && row.release?.path === 'fast' };
  if (row.status === Status.Locked) return { kind: 'hold', proof: proved && row.lock?.reason === 'suspicious' };
  // A cancelled withdrawal keeps the seal it had earned: the council's cancel is said by its status, not by erasing it.
  if (row.status === Status.Cancelled && row.lock) return { kind: 'hold', proof: proved && row.lock.reason === 'suspicious' };
  if (row.status === Status.Cancelled) return { kind: 'void', proof: false };
  return { kind: 'wait', proof: false };
}

/** Whose word the verdict is. Only a proof-checking route credits the model. */
export function wordLabel(route: string | undefined, mockDeployment: boolean): string {
  if (route === undefined) return mockDeployment ? 'The word' : "The model's word";
  if (routeInfo(route).proofChecked) return "The model's word";
  return route === 'mock' ? "The stand-in's word" : 'The word submitted';
}

/** The timer of a withdrawal, with a square that fills as its window runs out. The words are the fact. */
export function TimerCell({ t, total, testId }: { t: Timer; total?: bigint; testId?: string }) {
  const text = timerText(t);
  if (t.kind === 'none') return null;
  const p = total === undefined || total === 0n ? 0 : t.passed ? 1 : Math.max(0, Math.min(1, 1 - t.left / Number(total)));
  return (
    <span className="timer" title={t.deadline !== undefined ? formatTimestamp(t.deadline) : undefined}>
      <i className="sq" aria-hidden="true" style={{ '--p': p } as React.CSSProperties} />
      <span data-testid={testId}>{text}</span>
    </span>
  );
}

/** One withdrawal as a line: the head of its details page. Its buttons are in the steps below it (ui/Steps.tsx). */
export function Pass({ row }: { row: WithdrawalRow }) {
  const feed = useFeed();
  const { params, chainTime } = feed;
  const tok = feed.token(row.token);
  const seal = sealOf(row);
  const mockDeployment = params !== undefined && !routeInfo(params.currentRoute).proofChecked;
  const t = timerOf(row.status, row.queuedAt, row.lock?.unlockAt, params?.grace, chainTime);
  const total = t.kind === 'grace' ? params?.grace : t.kind === 'unlock' ? params?.lock : undefined;
  const f = row.features;
  const id = row.id.toString();
  // With no verdict yet the square shows the request a CLEAN verdict would be proved for, its verdict cell hollow.
  const tokens = useRequestTokens(row.id, row.verdict?.v ?? Verdict.Clean);
  const mark = !row.verdict ? 'hypothetical' : routeInfo(row.verdict.route).proofChecked ? 'verified' : 'accepted';
  return (
    <article className={`pass${row.status === Status.Cancelled ? ' cancelled' : ''}`}>
      <RequestThumb model={{ tokens: tokens ?? null, verdict: mark }} label={`The request of withdrawal ${no(row.id)}: ${TEMPLATE.T} tokens, one mark each`} />
      <span className="lab no">
        <b>{id.padStart(2, '0')}</b>
      </span>
      <div className="who">
        <p className="amount">
          {tok ? (
            <>
              <span className="num">{formatAmount(row.amount, tok.decimals)}</span> <small>{tok.symbol}</small>
            </>
          ) : (
            row.amount.toString()
          )}
        </p>
        <p className="lab">
          to <Hash value={row.recipient} keep={4} />
          {f.newRecipient ? ' · new' : ''}
        </p>
      </div>
      <div className="share">
        <Meter label="of vault" bps={f.amountBps} value={formatBps(f.amountBps)} />
        <Meter label="out in 1 h" bps={f.outflow1hBps} value={formatBps(f.outflow1hBps)} />
      </div>
      <div className="verdict" data-testid={`verdict-${id}`}>
        <span className="lab">{wordLabel(row.verdict?.route, mockDeployment)}</span>
        {row.verdict ? <span className="word">{promptWord(row.verdict.v)}</span> : <span className="word none">none yet</span>}
        {row.verdict && <RouteState route={row.verdict.route} short />}
      </div>
      <div className="gate">
        <StatusState row={row} testId={`status-${id}`} />
        <TimerCell t={t} total={total} testId={`timer-${id}`} />
      </div>
      <Seal key={`${seal.kind}-${seal.proof}`} kind={seal.kind} proof={seal.proof} />
    </article>
  );
}
