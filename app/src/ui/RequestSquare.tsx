// The request drawn: 32 by 32 marks on a dark panel, one a token, in reading order. Solid marks for the withdrawal's
// own lines, a faint mark for the fixed prompt, outlines for the domain separator, dots for padding, and one
// larger cell for the verdict: yellow only when a proof was verified.
import { memo, useMemo, useState } from 'react';
import { cellInfo, SIDE, type SquareModel } from '../figures/requestSquare';

type Range = [number, number];

/** The lattice sits in a margin of 1.5 cells, so the larger verdict cell and the outlines are never cut. */
const MARGIN = 1.5;
const VIEW = SIDE + 2 * MARGIN;

/** A range of positions as row segments: [row, firstColumn, lastColumn]. */
function segments([a, b]: Range): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let row = Math.floor(a / SIDE); row <= Math.floor(b / SIDE); row++) {
    out.push([row, row === Math.floor(a / SIDE) ? a % SIDE : 0, row === Math.floor(b / SIDE) ? b % SIDE : SIDE - 1]);
  }
  return out;
}

const Cells = memo(function Cells({ model }: { model: SquareModel }) {
  const rows = useMemo(() => {
    const { tokens, verdict, changed } = model;
    const out = [];
    for (let j = 0; j < SIDE; j++) {
      const cells = [];
      for (let i = 0; i < SIDE; i++) {
        const p = j * SIDE + i;
        const { kind } = cellInfo(p);
        const id = tokens?.[p] ?? 0;
        const key = p;
        if (changed?.has(p)) {
          cells.push(<rect key={key} className="ring" x={i - 0.08} y={j - 0.08} width={1.16} height={1.16} />, <rect key={`${key}c`} className="t" x={i + 0.3} y={j + 0.3} width={0.4} height={0.4} />);
        } else if (kind === 'verdict') {
          const cls = verdict === 'verified' ? 'seal-cell' : verdict === 'accepted' ? 't' : 'o';
          cells.push(<rect key={key} className={cls} x={i - 0.12} y={j - 0.12} width={1.24} height={1.24} rx={0.1} strokeDasharray={verdict === 'hypothetical' ? '0.22 0.16' : undefined} />);
        } else if (kind === 'filler') {
          cells.push(<rect key={key} className="t" x={i + 0.42} y={j + 0.42} width={0.16} height={0.16} opacity={0.4} />);
        } else if (kind === 'end') {
          cells.push(<rect key={key} className="t" x={i + 0.27} y={j + 0.27} width={0.46} height={0.46} transform={`rotate(45 ${i + 0.5} ${j + 0.5})`} />);
        } else if (kind === 'domain') {
          cells.push(<rect key={key} className="o" x={i + 0.2} y={j + 0.2} width={0.6} height={0.6} />);
        } else if (kind === 'template') {
          // the shade follows the token id, so the fixed prompt reads as lines of writing
          cells.push(<rect key={key} className="t" x={i + 0.24} y={j + 0.24} width={0.52} height={0.52} opacity={tokens ? 0.14 + ((id * 37) % 7) * 0.035 : 0.12} />);
        } else {
          cells.push(<rect key={key} className="t" x={i + 0.14} y={j + 0.14} width={0.72} height={0.72} />);
        }
      }
      out.push(
        <g key={j} className="rowg" style={{ '--r': j } as React.CSSProperties}>
          {cells}
        </g>,
      );
    }
    return out;
  }, [model]);
  return <>{rows}</>;
});

export function RequestSquare({
  model,
  label,
  mark,
  onHover,
  onPick,
}: {
  model: SquareModel;
  /** What the picture shows, for a reader who cannot see it. */
  label: string;
  /** A run of positions to point out. */
  mark?: Range | null;
  onHover?: (position: number | null) => void;
  onPick?: (position: number) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const at = (e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>): number => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.min(SIDE - 1, Math.max(0, Math.floor(((e.clientX - box.left) / box.width) * VIEW - MARGIN)));
    const j = Math.min(SIDE - 1, Math.max(0, Math.floor(((e.clientY - box.top) / box.height) * VIEW - MARGIN)));
    return j * SIDE + i;
  };
  const set = (p: number | null) => {
    if (p === hover) return;
    setHover(p);
    onHover?.(p);
  };
  return (
    <svg
      className={`sq32${onPick ? ' pick' : ''}`}
      viewBox={`${-MARGIN} ${-MARGIN} ${VIEW} ${VIEW}`}
      role="img"
      aria-label={label}
      onPointerMove={onHover || onPick ? (e) => set(inside(e) ? at(e) : null) : undefined}
      onPointerLeave={() => set(null)}
      onClick={onPick ? (e) => inside(e) && onPick(at(e)) : undefined}
    >
      <g>
        {mark && segments(mark).map(([row, a, b]) => <rect key={row} className="band" x={a} y={row} width={b - a + 1} height={1} />)}
        <Cells model={model} />
        {hover !== null && <rect className="hover" x={(hover % SIDE) - 0.1} y={Math.floor(hover / SIDE) - 0.1} width={1.2} height={1.2} />}
      </g>
    </svg>
  );
}

/** The same square, small and still: the fingerprint of a request on the withdrawal's line. */
export function RequestThumb({ model, label }: { model: SquareModel; label: string }) {
  return (
    <svg className="sq32 thumb" viewBox={`${-MARGIN} ${-MARGIN} ${VIEW} ${VIEW}`} role="img" aria-label={label}>
      <Cells model={model} />
    </svg>
  );
}

/** True when the pointer is over the lattice itself, not the margin round it. */
function inside(e: React.PointerEvent<SVGSVGElement> | React.MouseEvent<SVGSVGElement>): boolean {
  const box = e.currentTarget.getBoundingClientRect();
  const m = (MARGIN / VIEW) * box.width;
  return e.clientX >= box.left + m && e.clientX <= box.right - m && e.clientY >= box.top + m && e.clientY <= box.bottom - m;
}
