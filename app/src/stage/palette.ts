// Colours and the seal's pattern, as the approved draft draws them (design/soul/r7/polish/index.html).
// Greys are the scenery; colour is kept for the money, the seal, verified and held.
export const BG = '#07080a';
export const W = '#f2f5f9';
export const G1 = '#a4aab3';
export const G2 = '#6d737d';
export const G25 = '#4a4f57';
export const G3 = '#383c43';
/** Yellow: verified by proof, and nothing else. */
export const Y = '#ffe600';
/** Red: FLAG and held. */
export const RED = '#ff3b2e';

export const BAYER: number[][] = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
].map((r) => r.map((v) => (v + 0.5) / 16));

export function hsl(h: number, s: number, l: number): string {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const q = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(q - 3, 9 - q, 1))));
  };
  return `rgb(${f(0)},${f(8)},${f(4)})`;
}

const CACHE = new Map<number, string[]>();

/**
 * The money's five-colour ramp, from its share `x` of the fast path's cap: cool (teal to violet) up to the
 * cap, hot (pink) past it.
 */
export function palette(x: number): string[] {
  const key = Math.round(Math.min(Math.max(x, 0), 3) * 100);
  let p = CACHE.get(key);
  if (p) return p;
  const v = key / 100;
  if (v <= 1) {
    const h = 166 + 78 * v;
    p = [-30, -15, 0, 14, 26].map((d, i) => hsl(h + d, [88, 92, 96, 96, 92][i], [76, 68, 60, 56, 60][i]));
  } else {
    const e = Math.min(1, (v - 1) / 1.4);
    p = [hsl(284 + 8 * e, 94, 72), hsl(302 + 8 * e, 100, 68), hsl(318 + 6 * e, 100, 65), hsl(334 + 4 * e, 100, 68), hsl(28, 100, 66)];
  }
  CACHE.set(key, p);
  return p;
}

/** The vault is full: its dots carry a calmer shade of the same ramp. */
export const VPAL: string[] = [-22, -11, 0, 11, 22].map((d, i) => hsl(208 + d, [44, 46, 48, 48, 46][i], [37, 39, 41, 43, 45][i]));
export const VGL = hsl(200, 62, 66);

/**
 * A seal: a 12 by 12 pattern, mirrored left to right, read from the bits of a hash (a claim digest, a model
 * id, a request hash). Its corners are always set, so it reads as a stamp. The same hash gives the same seal.
 */
export function glyph(hex: string): number[][] {
  const h = hex.replace(/^0x/, '').padEnd(18, '0');
  const g: number[][] = [];
  let k = 0;
  for (let r = 0; r < 12; r++) {
    g[r] = [];
    for (let q = 0; q < 6; q++) {
      const b = (parseInt(h[(k >> 2) % h.length], 16) >> (k & 3)) & 1;
      k++;
      g[r][q] = b;
      g[r][11 - q] = b;
    }
  }
  for (const [r, q] of [[0, 0], [0, 1], [1, 0], [0, 2], [2, 0]]) for (const rr of [r, 11 - r]) for (const qq of [q, 11 - q]) g[rr][qq] = 1;
  for (const rr of [1, 10]) for (const qq of [1, 10]) g[rr][qq] = 0;
  for (const rr of [5, 6]) for (const qq of [5, 6]) g[rr][qq] = 1;
  return g;
}
