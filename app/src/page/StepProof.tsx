// Step 3, Proof: the chat comes along as a small transcript, and the proof binds its three parts (model,
// prompt, reply) into one seal. The proof is the one on record: nothing is proved in this tab, the step plays
// while the recorded proof is brought out. Its seal is drawn from real hashes: the model id, the request
// hash, then the claim digest the proof was accepted for. On the mock route there is no proof and no seal.
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { fieldLine, TEMPLATE_CHAT } from '../lib/chat';
import { explorerUrl } from '../lib/explorer';
import { formatBps, promptWord, Verdict } from '../lib/format';
import { G1, G3, glyph, W } from '../stage/palette';
import { useApp } from '../state/app';
import { useRequest } from '../state/request';
import { MODEL_NAME, Word } from './bits';
import { reducedMotion, usePage } from './model';

// The step's timeline, in seconds, as the approved draft plays it.
const PV0 = 0.6;
const BIND = [PV0 + 0.1, PV0 + 1.0, PV0 + 1.9];
const LOCK = PV0 + 2.8;
const DONE = PV0 + 3.5;

interface Play {
  /** Brackets drawn (parts reached), rows bound, the seal closed. */
  reached: number;
  bound: number;
  locked: boolean;
}

const ALL: Play = { reached: 3, bound: 3, locked: true };

function NoProof() {
  const m = usePage();
  return (
    <div className="noproof" data-testid="no-proof">
      <div className="gt cap">Proof</div>
      <p>No proof on the mock route. MockVerifier checks none: it accepts the claim the demo names.</p>
      <div className="gr">
        <span />
        <span className="k">Stand-in</span>
        <span className="v br">{m.replay.word !== undefined && <Word v={m.replay.word} />}</span>
      </div>
    </div>
  );
}

function Proof() {
  const { cfg } = useApp();
  const m = usePage();
  const { row, replay, run } = m;
  const done = replay.proved === true;
  const [play, setPlay] = useState<Play>(done ? ALL : { reached: 0, bound: 0, locked: false });
  const [fresh] = useState(!done);
  const shown = done ? ALL : play;
  const pv = useRef<HTMLDivElement>(null);
  const tr = useRef<HTMLDivElement>(null);
  const partM = useRef<HTMLDivElement>(null);
  const partP = useRef<HTMLDivElement>(null);
  const partR = useRef<HTMLDivElement>(null);
  const seal = useRef<HTMLDivElement>(null);
  const glc = useRef<HTMLCanvasElement>(null);
  const [geo, setGeo] = useState<{ bk: { left: number; top: number; height: number }[]; wires: string[] }>();
  const req = useRequest(row?.id, run?.v ?? Verdict.Clean, 'proof');
  // The same claim, one part at a time: the seal changes whole each time a part is bound.
  const hashes = [req.data?.epoch.modelId ?? run?.digest, req.data?.requestHash ?? run?.digest, run?.digest];
  const [h0, h1, h2] = hashes;
  const proved = useEffectEvent(() => m.proved());

  // A bracket on each part of the transcript, and a wire from each bracket to its line of the seal.
  useLayoutEffect(() => {
    const root = pv.current;
    if (!root || !tr.current || !seal.current) return;
    const place = () => {
      const o = root.getBoundingClientRect();
      const R = (e: Element) => {
        const r = e.getBoundingClientRect();
        return { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
      };
      const t = R(tr.current!);
      const sl = R(seal.current!);
      const rows = [...seal.current!.querySelectorAll('.pr')].map(R);
      const bx = Math.round(t.x + t.w) + 5;
      const xs = [bx + 27, bx + 20, bx + 13];
      const bk: { left: number; top: number; height: number }[] = [];
      const wires: string[] = [];
      [partM, partP, partR].forEach((p, i) => {
        const r = R(p.current!);
        const y0 = Math.round(r.y + 4);
        const y1 = Math.round(r.y + r.h - 4);
        bk.push({ left: bx, top: y0, height: y1 - y0 });
        const yb = Math.round((y0 + y1) / 2) + 0.5;
        const yr = Math.round(rows[i].y + rows[i].h / 2) + 0.5;
        wires.push(`M${bx + 6} ${yb}H${xs[i] + 0.5}V${yr}H${Math.round(sl.x)}`);
      });
      setGeo((was) => (was && JSON.stringify(was) === JSON.stringify({ bk, wires }) ? was : { bk, wires }));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(root);
    return () => ro.disconnect();
  }, [m.message, replay.word]);

  // The play: reach a part, scan it, bind its row; then the seal closes and the proof is there.
  useEffect(() => {
    if (done || !replay.proving) return;
    if (reducedMotion()) {
      const t = window.setTimeout(proved, 0);
      return () => window.clearTimeout(t);
    }
    const timers: number[] = [];
    const at = (s: number, fn: () => void) => timers.push(window.setTimeout(fn, s * 1000));
    BIND.forEach((t, i) => {
      at(t, () => setPlay((p) => ({ ...p, reached: i + 1 })));
      at(t + 0.45, () => setPlay((p) => ({ ...p, bound: i + 1 })));
    });
    at(LOCK, () => setPlay((p) => ({ ...p, locked: true })));
    at(DONE, proved);
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [done, replay.proving]);

  // The seal's dots, and the scan that carries each part of the transcript into it.
  useEffect(() => {
    const cv = glc.current;
    const root = pv.current;
    if (!cv || !root || !h2) return;
    const g = cv.getContext('2d')!;
    const pats = [h0 ?? h2, h1 ?? h2, h2].map(glyph);
    const draw = (a: number[][] | null, b: number[][] | null, sweep: number, col: string) => {
      const k = cv.width / 96;
      g.setTransform(k, 0, 0, k, 0, 0);
      g.clearRect(0, 0, 96, 96);
      for (let r = 0; r < 12; r++) {
        for (let q = 0; q < 12; q++) {
          const pat = sweep > (r + q) * 0.022 ? b : a;
          if (pat && pat[r][q]) {
            g.fillStyle = col;
            g.fillRect(q * 8 + 1, r * 8 + 1, 6, 6);
          } else {
            g.fillStyle = G3;
            g.fillRect(q * 8 + 3, r * 8 + 3, 2, 2);
          }
        }
      }
    };
    if (done || reducedMotion()) {
      draw(pats[2], pats[2], 9, W);
      return;
    }
    const wg = root.closest('.wg') as HTMLElement | null;
    const fxc = wg?.querySelector('canvas.wfx') as HTMLCanvasElement | null;
    const fx = fxc?.getContext('2d') ?? null;
    const t0 = performance.now();
    const scans: { x: number; w: number; y0: number; y1: number; t0: number; d: number }[] = [];
    const dots: { x0: number; y0: number; x1: number; y1: number; t0: number; d: number }[] = [];
    const started = [false, false, false];
    const parts = [partM, partP, partR];
    const ease = (u: number) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
    let raf = 0;
    const frame = (now: number) => {
      const T = (now - t0) / 1000;
      // Which pattern the seal shows: it changes 0.6 s after a part is reached.
      let ia = -1;
      let tSwap = 0;
      BIND.forEach((t, i) => {
        if (T >= t + 0.6) {
          ia = i;
          tSwap = t + 0.6;
        }
      });
      draw(ia > 0 ? pats[ia - 1] : null, ia >= 0 ? pats[ia] : null, T - tSwap, T >= LOCK ? W : G1);
      if (wg && fxc && fx) {
        const o = wg.getBoundingClientRect();
        const R = (e: Element) => {
          const r = e.getBoundingClientRect();
          return { x: r.left - o.left - wg.clientLeft, y: r.top - o.top - wg.clientTop, w: r.width, h: r.height };
        };
        BIND.forEach((t, i) => {
          if (T < t || started[i] || !parts[i].current) return;
          started[i] = true;
          const b = R(parts[i].current!);
          const gl = R(cv);
          const d = i === 1 ? 0.55 : 0.3;
          const n = i === 1 ? 90 : 30;
          scans.push({ x: b.x, w: b.w, y0: b.y, y1: b.y + b.h, t0: T + 0.12, d });
          for (let k = 0; k < n; k++) {
            const u = Math.random();
            const j = Math.floor(Math.random() * 144);
            dots.push({ x0: b.x + 12 + Math.random() * (b.w - 24), y0: b.y + b.h * u, x1: gl.x + ((j % 12) + 0.5) * (gl.w / 12), y1: gl.y + (Math.floor(j / 12) + 0.5) * (gl.w / 12), t0: T + 0.12 + u * d, d: 0.45 + Math.random() * 0.25 });
          }
        });
        const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
        const w = wg.clientWidth;
        const h = wg.clientHeight;
        if (fxc.width !== w * dpr || fxc.height !== h * dpr) {
          fxc.width = w * dpr;
          fxc.height = h * dpr;
          fxc.style.width = `${w}px`;
          fxc.style.height = `${h}px`;
        }
        fx.setTransform(dpr, 0, 0, dpr, 0, 0);
        fx.clearRect(0, 0, w, h);
        fx.fillStyle = W;
        for (let i = dots.length - 1; i >= 0; i--) {
          const p = dots[i];
          const u = (T - p.t0) / p.d;
          if (u < 0) continue;
          if (u >= 1) {
            dots.splice(i, 1);
            continue;
          }
          const e = ease(u);
          fx.globalAlpha = u < 0.15 ? u / 0.15 : 1;
          fx.fillRect(Math.round((p.x0 + (p.x1 - p.x0) * e) / 2) * 2, Math.round((p.y0 + (p.y1 - p.y0) * (e * e)) / 2) * 2, 2, 2);
        }
        for (let i = scans.length - 1; i >= 0; i--) {
          const q = scans[i];
          const u = (T - q.t0) / q.d;
          if (u < 0) continue;
          if (u >= 1) {
            scans.splice(i, 1);
            continue;
          }
          const y = Math.round(q.y0 + (q.y1 - q.y0) * u);
          for (let k = 0; k < 10; k++) {
            const yy = y - k * 2;
            if (yy < q.y0) break;
            fx.globalAlpha = k ? 0.16 * (1 - k / 10) : 0.9;
            fx.fillRect(q.x, yy, q.w, k ? 2 : 1);
          }
        }
        fx.globalAlpha = 1;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      if (fxc && fx) fx.clearRect(0, 0, fxc.width, fxc.height);
    };
  }, [done, h0, h1, h2]);

  if (!row || replay.word === undefined || !run) return null;
  const flag = replay.word === Verdict.Suspicious;
  const message = m.message ?? '';
  const marked = flag ? fieldLine(message, 'outflow_1h_bps') : undefined;
  const bytes = (run.proof.length - 2) / 2;
  const url = explorerUrl(cfg.deployment.chainId, 'tx', run.tx);
  return (
    <div className={`pv${fresh ? ' fresh' : ''}`} ref={pv} data-testid="proof">
      <div className="tr" ref={tr} data-tr>
        <div className="trh" ref={partM}>
          <i className="av" />
          <b>{MODEL_NAME}</b>
        </div>
        <div className="trp" ref={partP}>
          <div className="sysl">System</div>
          <div className="c2">{TEMPLATE_CHAT.system.split('\n\n')[0]}</div>
          <div className="trx">{TEMPLATE_CHAT.turns.length} earlier exchanges</div>
          <div className="m u">
            {marked ? (
              <div className="fw">
                <div className="bub">
                  {message.split('\n').map((line, i, all) => (
                    <span key={i} className={line === marked ? 'f1' : undefined}>
                      {line}
                      {i < all.length - 1 ? '\n' : ''}
                    </span>
                  ))}
                </div>
                <i />
                {/* The line's plain reading, as a fact: nobody knows why the model said FLAG. */}
                <div className="trn" data-testid="flag-note">
                  {formatBps(row.features.outflow1hBps)} of the vault this hour
                </div>
              </div>
            ) : (
              <div className="bub">{message}</div>
            )}
          </div>
        </div>
        <div className="tra" ref={partR}>
          <div className="m a">
            <i className="av" />
            <div className="bub">{promptWord(replay.word)}</div>
          </div>
        </div>
      </div>
      {[0, 1, 2].map((i) => (
        <i key={i} className={`bk${shown.reached > i ? ' on' : ''}`} style={geo?.bk[i]} />
      ))}
      <svg className="wires" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <path key={i} className={shown.bound > i ? 'on' : undefined} d={geo?.wires[i]} />
        ))}
      </svg>
      <div className={`seal${done ? ' done' : ''}`} ref={seal}>
        <canvas ref={glc} width={216} height={216} />
        {['Model', 'Prompt', 'Reply'].map((k, i) => (
          <div key={k} className={`pr${shown.bound > i ? ' on' : ''}`}>
            <span className="k">{k}</span>
            <span className="v">bound</span>
          </div>
        ))}
        <div className="pmk" data-testid="proof-state">
          {done ? (
            <span className="br">
              <i className="mk" />
              Proved
            </span>
          ) : (
            <span className="dim blink">Proving</span>
          )}
        </div>
        {/* The proof is the one on record: its size is the calldata's, read from the Sepolia transaction. */}
        <div className="pf" data-testid="proof-on-record" title={`The proof on record: ${bytes.toLocaleString('en-GB')} bytes of calldata in verdict transaction ${run.tx} on Sepolia. Nothing is proved in this tab.`}>
          <span>on record</span>
          <b>{bytes.toLocaleString('en-GB')} bytes</b>
        </div>
        <div className="pf">
          <span>SP1 Groth16</span>
          <a className="lnk" href={url} target="_blank" rel="noreferrer" title={`Verdict transaction ${run.tx} on Sepolia`} data-testid="proof-tx">
            Sepolia
          </a>
        </div>
      </div>
    </div>
  );
}

export function StepProof() {
  const m = usePage();
  return m.mode === 'mock' ? <NoProof /> : <Proof />;
}
