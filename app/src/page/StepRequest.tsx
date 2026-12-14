// Step 1, Request: one amount, from the vault to the wallet, and the fast path's cap line. Disabled until a
// wallet is connected; on a public chain it only reads.
//
// The sandbox runs no model and no prover: it replays the runs on record. So its form offers the withdrawal
// on record, at its amount, and nothing to type. `Other amount` opens the field, and says first that no
// reply will come. On the mock route a stand-in answers any amount, and the field is open.
import { useEffect, useRef, useState } from 'react';
import { formatAmount, formatBps } from '../lib/format';
import { palette } from '../stage/palette';
import { useApp } from '../state/app';
import { useFeed } from '../state/feed';
import { resetSandbox, shortAddr } from '../ui/Wallet';
import { no } from './bits';
import { usePage } from './model';

/** Which story to play: each stack's run on record, side by side. Choosing one shows its stack, on this page. */
function Choice() {
  const app = useApp();
  const m = usePage();
  if (app.stories.length < 2) return null;
  return (
    <>
      <div className="choice" role="radiogroup" aria-label="Which withdrawal">
        {app.stories.map((s) => {
          const chosen = s.stack === app.cfg.stack;
          return (
            <button
              key={s.stack}
              type="button"
              role="radio"
              aria-checked={chosen}
              className={`opt${chosen ? ' on' : ''}`}
              disabled={app.switching !== null}
              onClick={() => app.switchStack(s.stack)}
              data-testid={`story-${s.word}`}
            >
              <b>{s.title}</b>
              <span>{app.switching === s.stack ? 'Starting...' : `${formatAmount(s.amount, m.decimals)} ${m.symbol}`}</span>
            </button>
          );
        })}
      </div>
      {app.switchError && (
        <p className="fnote" data-testid="switch-error">
          That one did not start: {app.switchError}
        </p>
      )}
    </>
  );
}

export function StepRequest() {
  const app = useApp();
  const m = usePage();
  const feed = useFeed();
  const f = m.form;
  const on = m.canSend && m.connected && m.ready;
  const fmt = (x: bigint | undefined) => (x === undefined ? '' : formatAmount(x, m.decimals));
  const input = useRef<HTMLInputElement>(null);
  const replayOnly = !!app.sandbox && !m.mock;
  // This stack's run on record, once the gate has numbered past it.
  const story = app.stories.find((s) => s.stack === app.cfg.stack);
  const played = story && BigInt(feed.rows.length) >= story.id ? story : undefined;
  // A new withdrawal offers what the page offered first: a story that has run here starts again, fresh.
  const replay = replayOnly && played !== undefined && m.ready;
  const { restartStack, switching, switchError } = app;
  useEffect(() => {
    // After a failed start, the error shows and nothing is tried again by itself.
    if (replay && switching === null && switchError === null) restartStack(app.cfg.stack);
  }, [replay, switching, switchError, restartStack, app.cfg.stack]);
  const presetKey = f.preset ? f.preset.id.toString() : '';
  const [otherFor, setOtherFor] = useState<string>();
  const fixed = replayOnly && f.preset !== undefined && otherFor !== presetKey;
  const recorded = f.preset ? `${fmt(f.preset.amount)} ${m.symbol}` : '';
  const toOther = () => {
    setOtherFor(presetKey);
    f.setText('');
  };
  const toRecord = () => {
    setOtherFor(undefined);
    if (f.preset) f.setText(fmt(f.preset.amount));
  };
  // The field has the focus when the form wakes. The first click or the first digit takes the whole number,
  // so a typed amount replaces it.
  const fresh = useRef(false);
  useEffect(() => {
    if (!on) return;
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    fresh.current = true;
  }, [on, fixed]);

  const cap = f.cap;
  const x = cap && cap.cap > 0n ? Number((cap.used * 1000n) / cap.cap) / 1000 : 3;
  const before = cap ? (cap.over ? 0 : cap.before) : 0;
  const added = cap ? (cap.over ? 1 : cap.after - cap.before) : 0;
  const waiting = f.preset ? Number(f.preset.id) - 1 : 0;
  // Every number names its source.
  const at = feed.blockNumber !== undefined ? ` at block ${feed.blockNumber.toString()}` : '';
  const capBps = feed.params?.fastCapBps;
  const sources = {
    vault: `balanceOf(bridge) on ${m.symbol}${at}`,
    wallet: `balanceOf(wallet) on ${m.symbol}${at}`,
    cap: `The gate's fastOutflow24h(${m.symbol}) plus this amount, over FAST_CAP_BPS${capBps !== undefined ? ` (${formatBps(capBps)})` : ''} of the bridge's balance${at}. Past it, a CLEAN verdict locks the withdrawal with reason cap.`,
  };

  return (
    <div className={`form${on ? '' : ' off'}`} data-testid="form">
      <Choice />
      <div className="fbox">
        <div className="fl">
          <span className="cap">From</span>
          <b>Vault</b>
          <span className="bal">
            Balance{' '}
            <b data-testid="vault-balance" title={sources.vault}>
              {fmt(m.numbers.vault)}
            </b>
          </span>
        </div>
        {fixed ? (
          <div className="num fixed">
            <span className="amt" data-testid="amount-fixed">
              {fmt(f.preset!.amount)}
            </span>
            <span className="unit">{m.symbol}</span>
            <button type="button" className="lnk other" disabled={!on} onClick={toOther} data-testid="other-amount">
              Other amount
            </button>
          </div>
        ) : (
        <label className="num">
          <input
            ref={input}
            className="amt"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            placeholder="0"
            aria-label={`Amount in ${m.symbol}`}
            value={f.text}
            disabled={!on}
            onChange={(e) => f.setText(e.target.value.replace(/,/g, '.').replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1').slice(0, 9))}
            onKeyDown={(e) => {
              if (fresh.current && /^[0-9.,]$/.test(e.key)) e.currentTarget.select();
              fresh.current = false;
            }}
            onMouseDown={(e) => {
              if (!fresh.current || document.activeElement !== e.currentTarget) return;
              e.preventDefault();
              e.currentTarget.select();
              fresh.current = false;
            }}
            data-testid="amount"
          />
          <span className="unit">{m.symbol}</span>
        </label>
        )}
      </div>
      <div className="arr">
        <i />
      </div>
      <div className="fbox">
        <div className="fl">
          <span className="cap">To</span>
          <b data-testid="to">{!m.connected || f.toWallet || !f.recipient ? 'Wallet' : shortAddr(f.recipient)}</b>
          <span className="bal" data-testid="wallet-balance">
            {!m.connected ? (
              'Not connected'
            ) : f.toWallet || !f.recipient ? (
              <>
                Balance <b title={sources.wallet}>{fmt(m.numbers.held)}</b>
              </>
            ) : (
              'Recipient on record'
            )}
          </span>
        </div>
      </div>
      <div className="hour">
        <div className="hl">
          <span className="cap">Fast path, 24 h</span>
          <span data-testid="cap-line" title={sources.cap}>
            {cap?.over && <span className="cap ht ovc">Over cap</span>}
            <b>{cap ? fmt(cap.used) : fmt(m.numbers.fastOutflow24h)}</b> / {cap ? fmt(cap.cap) : ''} {m.symbol}
          </span>
        </div>
        <div className="hbar">
          <i className="u" style={{ width: `${before * 100}%` }} />
          <i style={{ left: `${before * 100}%`, width: `${added * 100}%`, background: cap?.over ? 'var(--hot)' : palette(x)[2] }} />
        </div>
      </div>
      {on && f.tooMuch && <p className="fnote">More than the vault holds.</p>}
      {on && f.stale && f.preset && (
        <p className="fnote" data-testid="stale">
          The clock hour has turned since {waiting > 0 ? `the ${waiting} before it were queued` : 'the sandbox started'}: the gate would no longer write the message on record for {no(f.preset.id)}, so no reply would come.{' '}
          {app.sandbox && (
            <button type="button" className="lnk" onClick={() => resetSandbox(app)} data-testid="stale-reset">
              Reset
            </button>
          )}
        </p>
      )}
      {on && fixed && f.preset && (
        <p className="fnote" data-testid="on-record">
          No model runs here: the sandbox replays {no(f.preset.id)} as it ran on Sepolia, Maverick's reply and proof included.
        </p>
      )}
      {on && replayOnly && !played && !fixed && !f.onRecord && (
        <div className="notice" data-testid="no-reply-ahead">
          <b>{f.preset ? 'No reply for this amount' : `No run on record for ${no(BigInt(feed.rows.length) + 1n)}`}</b>
          <p>
            {f.preset ? `Only ${recorded} has a run to replay. ` : ''}Maverick will not answer: this withdrawal waits the grace hour, then goes to the council.
          </p>
          {f.preset ? (
            <button type="button" className="btn" onClick={toRecord} data-testid="back-to-record">
              Back to {recorded}
            </button>
          ) : (
            <button type="button" className="btn" onClick={() => resetSandbox(app)} data-testid="start-over">
              Start over
            </button>
          )}
        </div>
      )}
    </div>
  );
}
