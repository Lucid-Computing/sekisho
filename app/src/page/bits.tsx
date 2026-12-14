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
