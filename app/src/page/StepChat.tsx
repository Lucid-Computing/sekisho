// Step 2, Maverick: a chat, text only, one style. Its text is real: the system prompt and the example
// exchanges of the prompt template, then the message the gate wrote for this withdrawal, decoded from its
// request. The reply is the word of the run on record, replayed; with no run on record, none comes. On the
// mock route there is no chat, since no model ran: a stand-in's word is chosen by hand.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TEMPLATE_CHAT } from '../lib/chat';
import { chainName, explorerUrl } from '../lib/explorer';
import { promptWord, Verdict } from '../lib/format';
import { useApp } from '../state/app';
import { resetSandbox } from '../ui/Wallet';
import { Arrow, MODEL_NAME } from './bits';
import { reducedMotion, usePage } from './model';

/** How many characters of `text` are shown, growing at `cps` a second once `on`. */
function useTyped(text: string | undefined, cps: number, on: boolean, delay = 0): number {
  const [n, setN] = useState(0);
  const [of, setOf] = useState(text);
  if (text !== of) {
    setOf(text);
    setN(0);
  }
  const full = text?.length ?? 0;
  useEffect(() => {
    if (!on || text === undefined || full === 0) return;
    if (reducedMotion()) {
      const t = window.setTimeout(() => setN(full), 0);
      return () => window.clearTimeout(t);
    }
    let raf = 0;
    const t0 = performance.now() + delay;
    const tick = (now: number) => {
      const k = Math.min(full, Math.max(0, Math.floor(((now - t0) / 1000) * cps)));
      setN(k);
      if (k < full) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, full, cps, on, delay]);
  return on ? Math.min(n, full) : full;
}

/**
 * The grace hour is over: the gate takes no verdict for this withdrawal now (SPEC § 2.2). In place of the
 * text box: what happened, and the two ways on. The foot's button escalates; the sandbox can start over.
 */
function Late() {
  const app = useApp();
  const m = usePage();
  const end = m.timer.deadline;
  const at = end === undefined ? '' : ` at ${new Date(Number(end) * 1000).toISOString().slice(11, 16)} UTC`;
  const no = m.row ? `No. ${m.row.id.toString().padStart(2, '0')}` : 'this withdrawal';
  return (
    <div className="notice" data-testid="grace-over">
      <b>Too late for a verdict</b>
      <p>
        The grace hour of {no} ended{at}. The gate takes no verdict for it now. Escalate holds it for the council{app.sandbox ? ', or start over from the deployment' : ''}.
      </p>
      {app.sandbox && (
        <button type="button" className="btn" onClick={() => resetSandbox(app)} data-testid="grace-reset">
          Start over
        </button>
      )}
    </div>
  );
}

function StandIn() {
  const m = usePage();
  return (
    <div className="standin" data-testid="standin">
      <div className="sysl">Stand-in</div>
      <p>No model runs on the mock route. Choose the stand-in's word for this withdrawal.</p>
      <div className="pair" role="group" aria-label="The stand-in's word">
        {[Verdict.Clean, Verdict.Suspicious].map((v) => (
          <button key={v} type="button" className="btn" aria-pressed={m.replay.word === v} disabled={m.busy || m.flow.graceOver} onClick={() => m.chooseWord(v)} data-testid={`word-${promptWord(v)}`}>
            {promptWord(v)}
          </button>
        ))}
      </div>
      {m.flow.graceOver && <Late />}
    </div>
  );
}

export function StepChat() {
  const { cfg } = useApp();
  const m = usePage();
  const thread = useRef<HTMLDivElement>(null);
  const chat = m.chat;
  const composing = chat === 'compose';
  // The message is written into the text box, as if typed. Then the send arrow is the white control.
  const typed = useTyped(m.message, 110, composing, 300);
  const composed = m.message !== undefined && typed >= m.message.length;
  // The word arrives letter by letter when this chat saw it come; after a reload it is simply there.
  const [sawThinking, setSaw] = useState(chat === 'thinking');
  if (chat === 'thinking' && !sawThinking) setSaw(true);
  const word = m.replay.word !== undefined && chat === 'answered' ? promptWord(m.replay.word) : undefined;
  const letters = useTyped(word, 9, sawThinking && chat === 'answered');
  const writing = word !== undefined && letters < word.length;

  // As chat apps do: the thread stays at its end as it grows.
  const sent = !composing;
  useLayoutEffect(() => {
    const t = thread.current;
    if (t) t.scrollTop = t.scrollHeight;
  }, [sent, chat, letters, composed]);
  useEffect(() => {
    const t = thread.current;
    if (!t) return;
    const ro = new ResizeObserver(() => (t.scrollTop = t.scrollHeight));
    ro.observe(t);
    return () => ro.disconnect();
  }, []);

  if (chat === 'standin') return <StandIn />;
  const url = m.run ? explorerUrl(cfg.deployment.chainId, 'tx', m.run.tx) : undefined;
  return (
    <>
      <div className="ch">
        <i className="av lg" />
        <b>{MODEL_NAME}</b>
        <span>AI model</span>
        {m.mode === 'record' && m.run && (
          <a className="lnk rec" href={url} target="_blank" rel="noreferrer" title={`The reply is the run on record: verdict transaction ${m.run.tx} on Sepolia. No model runs in this tab.`} data-testid="run-on-record">
            Run on record
          </a>
        )}
      </div>
      <div className="thread" ref={thread} data-testid="thread">
        <div className="sysl">System</div>
        <div className="sysb tx">{TEMPLATE_CHAT.system}</div>
        {TEMPLATE_CHAT.turns.map((t, i) => (
          <Exchange key={i} user={t.user} assistant={t.assistant} />
        ))}
        {sent && m.message !== undefined && (
          <div className="m u new" data-testid="sent-message">
            <div className="bub tx">{m.message}</div>
          </div>
        )}
        {(chat === 'thinking' || chat === 'answered') && (
          <div className="m a new">
            <i className="av" />
            <div className="bub tx" data-testid="reply">
              {word === undefined ? (
                <span className="dots" aria-label="Maverick is writing">
                  <i />
                  <i />
                  <i />
                </span>
              ) : (
                <>
                  {word.slice(0, letters)}
                  {writing && <i className="crt" />}
                </>
              )}
            </div>
          </div>
        )}
      </div>
      {m.flow.graceOver && <Late />}
      {composing && !m.flow.graceOver && (
        <div className="comp">
          <div className="tx compT" data-testid="composer">
            {(m.message ?? '').slice(0, typed)}
            <i className="crt" />
          </div>
          <button type="button" className="send" aria-label="Send to Maverick" disabled={!composed || m.flow.graceOver} onClick={m.send} data-testid="send">
            <Arrow />
          </button>
        </div>
      )}
      {m.runsFailed && (
        <p className="quiet" data-testid="runs-failed">
          The runs on record could not be read from {chainName(cfg.deployment.chainId)}.{' '}
          <button type="button" className="lnk" onClick={m.reloadRuns}>
            Read again
          </button>
        </p>
      )}
      {chat === 'silent' && (
        <p className="quiet" data-testid="no-reply">
          No reply on record for this message.
        </p>
      )}
    </>
  );
}

function Exchange({ user, assistant }: { user: string; assistant: string }) {
  return (
    <>
      <div className="m u">
        <div className="bub tx">{user}</div>
      </div>
      <div className="m a">
        <i className="av" />
        <div className="bub tx">{assistant}</div>
      </div>
    </>
  );
}
