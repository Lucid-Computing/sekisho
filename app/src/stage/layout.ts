// The page's geometry, as a pure function of the window: where the stage band, its vault, line, stops, gate
// and wallet stand, and where the widget floats above it. The proportions are the approved draft's
// (design/soul/r7/polish/index.html, layout()).
//
// The vault and the wallet come in three sizes. The page takes the largest one with which the line holds:
// the two stops keep their room between the vault and the gate, and the gate stays clear of them. The gate
// shrinks first, then the dots, then the vault and the wallet. When even the small size does not hold, the stage is
// dropped and the widget stands alone (docs/SPEC.md § 5.7).

/** A size of the vault and the wallet: columns and rows of cells. Rows come in slabs of 10. */
export interface BoxSize {
  name: 'large' | 'medium' | 'small';
  cols: number;
  rows: number;
}

export const SIZES: readonly BoxSize[] = [
  { name: 'large', cols: 50, rows: 20 },
  { name: 'medium', cols: 25, rows: 20 },
  { name: 'small', cols: 10, rows: 10 },
];

/** The pitch of the seal drawn beside a packet. */
export const SP = 4;
/** The top bar's height when it holds one row. */
export const TOP = 52;
const LOW = 46;
/** The least room the line keeps for the queue and the two stops, beyond their bays, in px. */
export const LINE_MIN = 110;
/**
 * The widget: its least and most height, and the least room under it, above the stage. WIDGET_FIT is its
 * tallest step after the chat (the proof, 447 px, measured at 1728 x 1000 on 2026-12-11): the gap under the
 * top bar gives way before the widget gets shorter than that.
 */
const WIDGET_MIN = 360;
const WIDGET_FIT = 448;
const WIDGET_MAX = 520;
const GAP_BELOW = 16;
/** Under this frame width the name of the vault or the wallet stands above its balance. */
const STACK_UNDER = 150;

export interface Geo {
  iw: number;
  ih: number;
  /** The top bar's height. */
  top: number;
  /** Whether the stage band is shown at this size. */
  stage: boolean;
  /** The size of the vault and the wallet: VC columns, VR rows, `cells` cells. */
  size: BoxSize['name'];
  VC: number;
  VR: number;
  cells: number;
  /** The band: its left edge in the window, its width and height. */
  left: number;
  SW: number;
  SH: number;
  /** Page padding. */
  px: number;
  /** m: the dot pitch of the vault, the wallet and the money. gm: the pitch of the gate's door. C = 2 gm: its blocks. */
  m: number;
  gm: number;
  C: number;
  /** The gate's grey: a larger gate is a shade calmer. */
  GS: string;
  /** GY: the line. V: the vault. W: the wallet. G: the gate. */
  GY: number;
  VX: number;
  VY: number;
  WX: number;
  WY: number;
  GX: number;
  GCX: number;
  GTY: number;
  DOORL: number;
  DOORT: number;
  /** The two stops on the line and the half width of their bays. */
  MAV: number;
  PRF: number;
  BH1: number;
  BH2: number;
  /** The room left on the line beyond the bays: the queue's, and the gaps between the stops and the gate. */
  free: number;
  /** Where a packet starts, waits at the gate, and stands before the wallet. */
  XSTART: number;
  GATEF: number;
  WFRONT: number;
  SEALY: number;
  /** The frame of the vault and of the wallet, and whether its name stands above its balance. */
  FW: number;
  FH: number;
  stack: boolean;
  /** The widget: its top edge and the most height a step may take. */
  widgetTop: number;
  widgetMax: number;
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** The band's height before the gate asks for more, and the dot pitch it gives. */
const bandOf = (ih: number) => Math.round(clamp(ih * 0.26, 188, 270));
const pitchOf = (sh0: number) => (sh0 >= 250 ? 7 : sh0 >= 225 ? 6 : 5);

function attempt(iw: number, ih: number, top: number, box: BoxSize, m: number): Geo {
  const VC = box.cols;
  const VR = box.rows;
  const SW = Math.min(iw, 1920);
  const sh0 = bandOf(ih);
  const px = SW >= 1400 ? 32 : 24;
  const VX = px + 6;
  const WX = SW - px - 6 - VC * m + 1;
  const v1 = VX + VC * m + 5;
  const BH1 = 8 * m;
  const BH2 = 7 * m + 34;
  const bays = 9 * m + 2 * BH1 + 2 * BH2;
  // The line for a gate of pitch gm: the gate stands between the middle of the band and the wallet, and
  // steps right, up to the wallet, when the stops need the room.
  const line = (gm: number) => {
    const C = 2 * gm;
    const front = 2 * C - 3 * m - 60;
    const need = v1 + bays + LINE_MIN - front;
    const GX = Math.min(WX - 6 - 8 * m - 12 * C, Math.max(Math.round((SW / 2 + WX) / 2) - 12 * m, need));
    const GATEF = GX + front;
    return { gm, C, GX, GATEF, free: GATEF - bays - v1 };
  };
  // The gate takes the room the window gives, up to twice its base size: the widget's tallest step keeps its
  // margins, the line keeps its length. It shrinks while the line does not hold.
  let L = line(clamp(Math.min(Math.floor((ih - top - LOW - 32 - 520 - 56) / 22), Math.floor((WX - 6 - 8 * m - v1 - 60 * m) / 24)), m, 2 * m));
  while (L.free < LINE_MIN && L.gm > m) L = line(L.gm - 1);
  const { gm, C, GX, GATEF } = L;
  const k = (gm - m) / m;
  const ch = (a: number, b: number) => Math.round(a + (b - a) * k);
  const GS = `rgb(${ch(91, 77)},${ch(97, 83)},${ch(106, 92)})`;
  const SH = Math.max(sh0, LOW + 22 * gm + 32);
  const GY = SH - LOW;
  const VY = GY - VR * m;
  const GTY = GY - 11 * C;
  const fr = Math.max(0, L.free);
  const MAV = Math.round(v1 + fr * 0.45 + BH1);
  const PRF = Math.round(MAV + BH1 + fr * 0.3 + BH2);
  // The widget floats above the stage, a little under the top bar: the gap grows with the window. Its
  // tallest step takes what is left, and the rest goes evenly above and under it.
  const free = ih - top - SH;
  const gap = clamp(Math.min(Math.round(free * 0.12), free - GAP_BELOW - WIDGET_FIT), 16, 72);
  const widgetMax = clamp(free - gap - GAP_BELOW, WIDGET_MIN, WIDGET_MAX);
  const widgetTop = top + gap + Math.max(0, Math.round((free - gap - GAP_BELOW - widgetMax) / 2));
  const FW = VC * m + 11;
  return {
    iw,
    ih,
    top,
    stage: L.free >= LINE_MIN && free - 16 - GAP_BELOW >= WIDGET_MIN,
    size: box.name,
    VC,
    VR,
    cells: VC * VR,
    left: Math.round((iw - SW) / 2),
    SW,
    SH,
    px,
    m,
    gm,
    C,
    GS,
    GY,
    VX,
    VY,
    WX,
    WY: VY,
    GX,
    GCX: GX + 6 * C,
    GTY,
    DOORL: GX + 3 * C,
    DOORT: GTY + 3 * C,
    MAV,
    PRF,
    BH1,
    BH2,
    free: L.free,
    XSTART: VX + VC * m + 3 * m,
    GATEF,
    WFRONT: WX - 3 * m,
    SEALY: GY - 54,
    FW,
    FH: VR * m + 9,
    stack: FW < STACK_UNDER,
    widgetTop,
    widgetMax,
  };
}

/** The geometry for a window of iw by ih, under a top bar `top` px high. */
export function layoutOf(iw: number, ih: number, top = TOP): Geo {
  // A finer dot pitch comes before a smaller box: the box keeps its cells as long as it can.
  for (const box of SIZES) {
    for (let m = pitchOf(bandOf(ih)); m >= 5; m--) {
      const g = attempt(iw, ih, top, box, m);
      if (g.stage) return g;
    }
  }
  // No stage: the widget sits under the top bar and the page scrolls.
  return { ...attempt(iw, ih, top, SIZES[SIZES.length - 1], 5), stage: false, widgetTop: top + 16, widgetMax: WIDGET_MAX };
}
