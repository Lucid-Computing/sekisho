// The request, cell by cell: the T = 1,024 token ids of one request (what requestOf returns) laid on a 32 by 32
// square, one cell a token, in reading order. This file says what each cell is; src/ui/RequestSquare.tsx draws it.
//
//   template tokens          the fixed prompt
//   feature fields           the withdrawal's own lines
//   the verdict at P         one cell: in the seal's red only when a proof was verified
//   the end token            the token after the verdict
//   the domain separator     the chain id, the gate address and the withdrawal id, digit by digit
//   padding                  the filler token, to position T - 1
import { DOMAIN_FIELDS, PROMPT_FIELDS, TEMPLATE, type FieldName } from '../lib/template';

export const SIDE = 32;

export type CellKind = 'template' | 'field' | 'name' | 'verdict' | 'end' | 'domain' | 'filler';

export interface CellInfo {
  position: number;
  kind: CellKind;
  field?: FieldName;
  /** First and last position (inclusive) of the run this cell belongs to. */
  start: number;
  end: number;
}

const KIND: CellKind[] = [];
const FIELD: (FieldName | undefined)[] = [];
const RUN: [number, number][] = [];

(function classify() {
  const T = TEMPLATE.T;
  for (let p = 0; p < T; p++) {
    KIND[p] = p < TEMPLATE.P ? 'template' : 'filler';
    RUN[p] = p < TEMPLATE.P ? [0, TEMPLATE.P - 1] : [TEMPLATE.P + 2, T - 1];
  }
  for (const name of PROMPT_FIELDS) {
    const f = TEMPLATE.fields[name];
    for (let i = 0; i < f.width; i++) {
      KIND[f.position + i] = name === 'tokenName' ? 'name' : 'field';
      FIELD[f.position + i] = name;
      RUN[f.position + i] = [f.position, f.position + f.width - 1];
    }
  }
  for (const name of DOMAIN_FIELDS) {
    const f = TEMPLATE.fields[name];
    for (let i = 0; i < f.width; i++) {
      KIND[f.position + i] = 'domain';
      FIELD[f.position + i] = name;
      RUN[f.position + i] = [f.position, f.position + f.width - 1];
    }
  }
  KIND[TEMPLATE.P] = 'verdict';
  RUN[TEMPLATE.P] = [TEMPLATE.P, TEMPLATE.P];
  KIND[TEMPLATE.P + 1] = 'end';
  RUN[TEMPLATE.P + 1] = [TEMPLATE.P + 1, TEMPLATE.P + 1];
})();

/** What the cell at a position is. */
export function cellInfo(position: number): CellInfo {
  const [start, end] = RUN[position];
  return { position, kind: KIND[position], field: FIELD[position], start, end };
}

/** How the verdict cell is drawn. Only a verdict accepted on a proof-checking route takes the signal colour. */
export type VerdictMark = 'verified' | 'accepted' | 'hypothetical';

export interface SquareModel {
  /** The T token ids; null while they load. */
  tokens: readonly number[] | null;
  /** verified: accepted on a proof-checking route. accepted: on a route that checks no proof. hypothetical: no verdict yet. */
  verdict: VerdictMark;
  /** Positions the reader changed in the browser. */
  changed?: ReadonlySet<number>;
}

/** What a changed token becomes: the other verdict word at P, the next digit in a field, else another digit token. */
export function changedToken(tokens: readonly number[], position: number): number {
  const id = tokens[position];
  const t = TEMPLATE;
  if (position === t.P) return id === t.verdictIds.CLEAN ? t.verdictIds.SUSPICIOUS : t.verdictIds.CLEAN;
  const digit = t.digitIds.indexOf(id);
  const kind = KIND[position];
  if (kind === 'domain' && FIELD[position] === 'gate') {
    const h = t.hexIds.indexOf(id);
    if (h >= 0) return t.hexIds[(h + 1) % t.hexIds.length];
  }
  if ((kind === 'field' || kind === 'domain') && digit >= 0) return t.digitIds[(digit + 1) % 10];
  return id === t.digitIds[1] ? t.digitIds[2] : t.digitIds[1];
}
