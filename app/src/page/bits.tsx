// Small parts the widget and Activity share.
import { promptWord, Verdict } from '../lib/format';

export const MODEL_NAME = 'Llama 4 Maverick';

export const no = (id: bigint) => `No. ${id.toString().padStart(2, '0')}`;

/** A countdown as the top bar's clock reads: 6 d 23:59:48, or 59:48 under an hour. */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const p = (n: number) => String(n).padStart(2, '0');
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const rest = `${p(Math.floor((s % 3_600) / 60))}:${p(s % 60)}`;
  if (d > 0) return `${d} d ${p(h)}:${rest}`;
  return h > 0 ? `${p(h)}:${rest}` : rest;
}

/** The verdict's word in its colour, outside the chat: CLEAN green, FLAG red. */
export function Word({ v }: { v: number }) {
  return <span className={v === Verdict.Clean ? 'gn' : 'rd'}>{promptWord(v)}</span>;
}

export function Tick() {
  return (
    <i className="tick">
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 8.5l3.5 3.5L13 4" />
      </svg>
    </i>
  );
}

export function Arrow() {
  return (
    <svg width="14" height="16" viewBox="0 0 16 18" aria-hidden="true">
      <path d="M8 17V2M2 8l6-6 6 6" fill="none" strokeWidth="2" strokeLinecap="square" />
    </svg>
  );
}

/**
 * Succinct's mark, where the app says prove or proved: their SP1 wraps the proof the gate checks. The paths are
 * those of succinct.xyz/images/logo-mark.svg, in the magenta of Succinct's brand kit. Never on the mock route: no proof exists there.
 */
export function SuccinctMark() {
  return (
    <span className="succ" title="Proof wrapped with SP1 by Succinct">
      <svg viewBox="0 0 20.7833 30" role="img" aria-label="Succinct">
        <path d="M20.7833 3.00065V9.00087L15.5875 12.0004V6.00022L10.3917 8.99978V15L5.19584 12.0004V6.00022L15.5875 0L20.7833 3.00065Z" />
        <path className="lt" d="M10.3917 15L5.19584 17.9996L0 15L5.19584 12.0004L10.3917 15Z" />
        <path d="M15.5875 17.9996V23.9998L5.19584 30L0 26.9994V20.9992L5.19584 17.9996V23.9998L10.3917 21.0002V15L15.5875 17.9996Z" />
        <path className="lt" d="M20.7833 15L15.5875 17.9996L10.3917 15L15.5875 12.0004L20.7833 15Z" />
      </svg>
    </span>
  );
}
