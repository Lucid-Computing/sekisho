// The widget: four steps on top, one step in the body, one button in the foot. It always shows the step where
// the visitor's withdrawal stands (lib/flow.ts); steps are not tabs.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { verifiedByProof } from '../lib/flow';
import { formatAmount } from '../lib/format';
import { useApp } from '../state/app';
import { netUrl } from '../ui/Wallet';
import { countdown, SuccinctMark, Word } from './bits';
import { reducedMotion, usePage } from './model';
import { StepChat } from './StepChat';
import { StepGate } from './StepGate';
import { StepProof } from './StepProof';
import { StepRequest } from './StepRequest';

export function Widget() {
  const { cfg } = useApp();
  const m = usePage();
  const { step, row, replay, foot } = m;
  const wg = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const fxl = useRef<HTMLDivElement>(null);
  const seen = useRef(0);

  // The height follows the step and glides to it; the top edge never moves.
  useLayoutEffect(() => {
    const el = wg.current;
    if (!el) return;
    el.style.transition = 'none';
    el.style.height = '';
    const h1 = el.offsetHeight;
    const h0 = seen.current;
    seen.current = h1;
    if (!h0 || h0 === h1 || reducedMotion()) return;
    el.style.height = `${h0}px`;
    void el.offsetHeight;
    el.style.transition = 'height .2s cubic-bezier(.3,.7,.2,1)';
    el.style.height = `${h1}px`;
    const t = window.setTimeout(() => {
      el.style.transition = 'none';
      el.style.height = '';
    }, 230);
    return () => window.clearTimeout(t);
  }, [step, row?.status, m.gate, m.outcomeHeld]);
  useEffect(() => {
    const el = wg.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (!el.style.height) seen.current = el.offsetHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** The chat comes along to the proof step: a copy of it shrinks into the transcript. */
  const shrink = () => {
    const from = body.current;
    const layer = fxl.current;
    const box = wg.current;
    if (!from || !layer || !box || reducedMotion()) return;
    const o = box.getBoundingClientRect();
    const r0 = from.getBoundingClientRect();
    const scroll = from.querySelector('.thread')?.scrollTop ?? 0;
    const copy = from.cloneNode(true) as HTMLElement;
    copy.className = 'shr';
    copy.querySelectorAll('[data-testid]').forEach((e) => e.removeAttribute('data-testid'));
    copy.style.cssText = `left:${r0.left - o.left - box.clientLeft}px;top:${r0.top - o.top - box.clientTop}px;width:${r0.width}px;height:${r0.height}px`;
    layer.appendChild(copy);
    const th = copy.querySelector('.thread');
    if (th) th.scrollTop = scroll;
    let tries = 0;
    const fly = () => {
      const to = box.querySelector('[data-tr]');
      if (!to) {
        if (tries++ < 20) requestAnimationFrame(fly);
        else copy.remove();
        return;
      }
      const r1 = to.getBoundingClientRect();
      copy.style.transform = `translate(${r1.left - r0.left}px,${r1.top - r0.top}px) scale(${r1.width / r0.width})`;
      copy.style.opacity = '0';
      window.setTimeout(() => copy.remove(), 560);
    };
    requestAnimationFrame(fly);
  };

  const act = () => {
    if (!foot || foot.disabled) return;
    switch (foot.action) {
      case 'connect':
        return m.connect();
      case 'sandbox':
        window.location.assign(netUrl(cfg.stack));
        return;
      case 'request':
        return void m.request();
      case 'prove':
        shrink();
        return m.prove();
      case 'submit':
        return void m.submit();
      case 'escalate':
        return void m.escalate();
      case 'retry':
        return m.retry();
      case 'new':
        return m.startNew();
    }
  };

  // Enter does what the white control of the step does.
  const enter = useRef<() => void>(() => undefined);
  useEffect(() => {
    enter.current = () => {
      if (step === 2 && m.chat === 'compose') (wg.current?.querySelector('.send:not(:disabled)') as HTMLButtonElement | null)?.click();
      else (wg.current?.querySelector('.foot .btn:not(:disabled)') as HTMLButtonElement | null)?.click();
    };
  });
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('button,a,dialog,.mlist,.actp')) return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      enter.current();
    };
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, []);

  const word = row?.verdict?.v ?? (m.mode === 'record' || m.mode === 'mock' ? replay.word : undefined);
  const provedShown = row !== undefined && (verifiedByProof(row) || (m.mode === 'record' && replay.proved === true));
  const results: React.ReactNode[] = [
    row ? `${formatAmount(row.amount, m.decimals)} ${m.symbol}` : null,
    row && word !== undefined ? <Word v={word} /> : null,
    provedShown ? (
      <>
        <i className="mk" />
        Proved
      </>
    ) : null,
    row && verifiedByProof(row) && m.reveal !== 'wait' ? (
      <span className={`yl${m.reveal === 'ticks' ? ' late' : ''}`}>
        <i className="mk v" />
        Verified
      </span>
    ) : null,
  ];
  const names = ['Request', m.mock ? 'Mock' : 'Maverick', 'Proof', 'Gate'];
  // A refusal at the gate step is said in the gate's own card.
  const error = m.error && !(step === 4 && m.gate === 'refused') ? m.error : undefined;

  return (
    <div className={`sk wg s${step}${step === 2 && m.chat !== 'standin' ? ' chat' : ''}`} role="group" aria-label="Withdrawal" ref={wg} data-testid="widget" data-step={step}>
      <div className="prog">
        {names.map((name, i) => (
          <div key={name} className={`stp${results[i] ? ' done' : ''}${step === i + 1 ? ' on' : ''}`} data-s={i + 1}>
            <span className="l1">
              <i className="ix">{i + 1}</i>
              {name}
            </span>
            <span className="res">{results[i]}</span>
          </div>
        ))}
      </div>
      <div className="body" ref={body}>
        {step === 1 && m.loading && <p className="quiet" style={{ margin: 16 }}>Loading…</p>}
        {step === 1 && !m.loading && <StepRequest />}
        {step === 2 && <StepChat key={row?.id.toString()} />}
        {step === 3 && <StepProof key={row?.id.toString()} />}
        {step === 4 && <StepGate key={row?.id.toString()} />}
      </div>
      {error && (
        <p className="werr" role="alert" data-testid="widget-error">
          {error}
        </p>
      )}
      {foot && !m.loading && (
        <div className="foot">
          <button type="button" className="btn pri" disabled={foot.disabled} onClick={act} data-testid="foot" data-action={foot.action}>
            {foot.label}
            {foot.action === 'prove' && <SuccinctMark />}
            {foot.wait !== undefined && foot.wait > 0 && <small>in {countdown(foot.wait)}</small>}
          </button>
        </div>
      )}
      <canvas className="wfx" aria-hidden="true" />
      <div className="fxl" ref={fxl} aria-hidden="true" />
    </div>
  );
}
