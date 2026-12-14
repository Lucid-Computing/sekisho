// The stage's canvas: it draws a scene (scene.ts) and animates from one scene to the next. It holds no truth
// of its own. When the scene changes, a packet rides to its new stop, the door opens or the bolt shuts, the
// money lands in the wallet or returns to the vault; at rest the canvas shows exactly the scene. No React
// here: the page hands it an element, a geometry (layout.ts) and scenes. The drawing is the approved
// draft's (design/soul/r7/polish/index.html).
import { SP, type Geo } from './layout';
import { BAYER, BG, G1, G2, G25, G3, glyph, palette, RED, VGL, VPAL, W, Y } from './palette';
import { CELLS, type Scene, type SceneEnd, type ScenePacket } from './scene';

type Anchor = 'start' | 'queue' | 'mav' | 'prf' | 'gate' | 'wfront';
type Phase = 'rest' | 'leave' | 'ride' | 'check' | 'beat' | 'bolting' | 'opening' | 'through' | 'landing' | 'exit' | 'back' | 'return' | 'gone';

interface Sprite {
  id: string;
  p: ScenePacket;
  n: number;
  part: boolean;
  H: number;
  pal: string[];
  seed: number;
  /** Not the visitor's own withdrawal: a small mark. */
  mini: boolean;
  at: Anchor;
  mv: { ax: number; to: Anchor; t0: number; dur: number } | null;
  phase: Phase;
  t0: number;
  dur: number;
  /** How it ended, once the scene no longer holds it. */
  end?: SceneEnd;
  /** The seal: beside the packet, flying to the door, or on the door. */
  seal: boolean;
  sealT0: number;
  sealAt: 'packet' | 'flying' | 'door';
  pat: number[][] | null;
  /** The gate's check of the proof has been played on the door, and the beat after it. */
  checked: boolean;
  beat: boolean;
  bolted: boolean;
  red: number;
  /** First wallet cell it lands in. */
  w0: number;
  cx: number;
  tag: HTMLElement;
}

interface Flight {
  s: Sprite;
  pat: number[][];
  x0: number;
  y0: number;
  p0: number;
  x1: number;
  y1: number;
  p1: number;
  t0: number;
  d: number;
}

/**
 * The gate's check as it is played once the verdict transaction has succeeded: the three parts pass at
 * CHECK_AT seconds, Verified shows at CHECK, and the door moves BEAT seconds later. The widget's check list
 * (ui/sekisho.css, .gcd.live) keeps the same times.
 */
export const CHECK_AT = [0.4, 1.0, 1.6];
export const CHECK = 2.1;
const BEAT = 1.1;

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const ease = (u: number) => {
  u = clamp(u, 0, 1);
  return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
};
const approach = (v: number, t: number, d: number) => (v < t ? Math.min(t, v + d) : Math.max(t, v - d));
const shapeH = (n: number) => clamp(Math.ceil(Math.sqrt(n * 1.5)), 1, 8);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function el(parent: HTMLElement, cls: string): HTMLElement {
  const e = document.createElement('div');
  e.className = cls;
  parent.appendChild(e);
  return e;
}

function html(e: HTMLElement & { _h?: string }, s: string) {
  if (e._h !== s) {
    e._h = s;
    e.innerHTML = s;
  }
}

export class StageEngine {
  private readonly root: HTMLElement;
  private readonly cv: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly reduced: boolean;
  private g: Geo | null = null;
  private scene: Scene | null = null;
  private placed = false;
  private T = 0;
  private last = 0;
  private raf = 0;
  private dpr = 1;
  private readonly sprites = new Map<string, Sprite>();
  private flights: Flight[] = [];
  private readonly door = { o: 0, bolt: 0, pat: null as number[][] | null, ver: false, ok: 0 };
  /**
   * What the page is told, so the widget can keep step with the drawing: "check" when the gate's check of a
   * verified proof starts on the door (it lasts CHECK seconds), "settled" when a packet has come to rest
   * after the gate or the council acted (landed, bolted, returned, gone).
   */
  onEvent?: (kind: 'check' | 'settled', id: string) => void;
  private tConn = -9;
  private wasConnected = false;
  /** The palette of each lit wallet cell: money keeps its colour when it lands. */
  private wpal: (string[] | undefined)[] = [];
  private fresh: { w0: number; n: number; t0: number; verified: boolean } | null = null;
  private walletText = '';
  private walletTint = '';
  private readonly lbl: Record<'vault' | 'balV' | 'mav' | 'prf' | 'gate' | 'wallet' | 'balW' | 'queue' | 'held', HTMLElement>;
  // The vault's cells this frame: 0 empty, 1 reserved, 2 chosen, 3 full.
  private readonly kind = new Uint8Array(CELLS);
  private readonly owner = new Int16Array(CELLS);
  private owners: { pal: string[]; seed: number; start: number; s?: Sprite }[] = [];
  private chosenStart = 0;
  private fullStart = 0;
  private miniW = 2;
  private queueRight = 0;
  private queueList: Sprite[] = [];
  private heldList: Sprite[] = [];

  constructor(root: HTMLElement, reduced: boolean) {
    this.root = root;
    this.reduced = reduced;
    this.cv = document.createElement('canvas');
    root.appendChild(this.cv);
    this.ctx = this.cv.getContext('2d')!;
    this.lbl = {
      vault: el(root, 'sl cap'),
      balV: el(root, 'sl'),
      mav: el(root, 'sl c'),
      prf: el(root, 'sl c'),
      gate: el(root, 'sl c cap'),
      wallet: el(root, 'sl cap'),
      balW: el(root, 'sl'),
      queue: el(root, 'tag'),
      held: el(root, 'tag'),
    };
    html(this.lbl.vault, '<b>Vault</b>');
    html(this.lbl.gate, '<b>Gate</b>');
    html(this.lbl.wallet, '<b>Wallet</b>');
    this.lbl.queue.hidden = true;
    this.lbl.held.hidden = true;
    if (!this.reduced) this.raf = requestAnimationFrame(this.loop);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.raf = -1;
    this.root.replaceChildren();
  }

  /** The window changed: take the new geometry. */
  resize(g: Geo) {
    this.g = g;
    const st = this.root.style;
    st.left = `${g.left}px`;
    st.width = `${g.SW}px`;
    st.height = `${g.SH}px`;
    this.dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    this.cv.width = g.SW * this.dpr;
    this.cv.height = g.SH * this.dpr;
    this.cv.style.width = `${g.SW}px`;
    this.cv.style.height = `${g.SH}px`;
    const pos = (e: HTMLElement, x: number, y: number) => {
      e.style.left = `${x}px`;
      e.style.top = `${y}px`;
    };
    const ly = g.VY - 6 - 21;
    pos(this.lbl.mav, g.MAV, g.GY + 9);
    pos(this.lbl.prf, g.PRF, g.GY + 9);
    pos(this.lbl.gate, g.GCX, g.GTY - 21);
    // The name of the vault and of the wallet, and its balance: on one line over the frame, or the name above
    // the balance over a narrow frame, both on the side of the window's edge.
    const at = (e: HTMLElement, top: number, left: number | null, right: number | null) => {
      e.style.top = `${top}px`;
      e.style.left = left === null ? '' : `${left}px`;
      e.style.right = right === null ? '' : `${right}px`;
    };
    const vl = g.VX - 6;
    const vr = g.SW - (g.VX - 6 + g.FW);
    const wr = g.SW - (g.WX - 6 + g.FW);
    at(this.lbl.vault, g.stack ? ly - 16 : ly, vl, null);
    at(this.lbl.balV, ly, g.stack ? vl : null, g.stack ? null : vr);
    at(this.lbl.wallet, g.stack ? ly - 16 : ly, g.stack ? null : g.WX - 6, g.stack ? wr : null);
    at(this.lbl.balW, ly, null, wr);
    for (const s of this.sprites.values()) s.mv = null;
    if (this.reduced) this.still();
  }

  /** The state changed: take the new scene. Packets the canvas was showing play their way to it. */
  update(scene: Scene) {
    const first = !this.placed;
    this.scene = scene;
    html(this.lbl.mav, `<b class="cap">${esc(scene.stops.model[0])}</b> ${esc(scene.stops.model[1])}`);
    html(this.lbl.prf, `<b class="cap">${esc(scene.stops.proof[0])}</b> ${esc(scene.stops.proof[1])}`);
    if (!scene.ready) return;
    this.placed = true;
    if (scene.wallet.connected && !this.wasConnected && !first) this.tConn = this.T;
    this.wasConnected = scene.wallet.connected;
    const seen = new Set<string>();
    for (const p of scene.packets) {
      seen.add(p.id);
      let s = this.sprites.get(p.id);
      const verifiedOnDoor = scene.gate.seal?.id === p.id && scene.gate.seal.state === 'verified';
      if (!s) {
        s = this.make(p);
        this.sprites.set(p.id, s);
        if (first || !p.current) {
          // Already there when the page opened, or somebody else's: it stands where the scene says.
          s.at = this.wanted(p);
          s.bolted = p.place === 'held';
          s.red = s.bolted ? 1 : 0;
          s.beat = s.bolted;
          s.checked = s.bolted;
          if (p.seal === 'formed') {
            s.seal = true;
            s.sealT0 = -9;
          }
          if (verifiedOnDoor) s.sealAt = 'door';
        } else {
          s.phase = 'leave';
          s.t0 = this.T;
          s.dur = 0.5 + s.n * 0.003;
        }
      }
      const was = s.mini;
      s.p = p;
      s.end = undefined;
      s.mini = !p.current;
      s.pal = palette(p.x);
      if (p.digest && !s.pat) s.pat = glyph(p.digest);
      if (was !== s.mini) {
        // The widget moved on to another withdrawal (or came back to this one): no ride, it just changes size.
        s.mv = null;
        s.at = this.wanted(p);
        if (s.phase !== 'gone') s.phase = 'rest';
      }
      if (p.place === 'held' || p.place === 'gate') {
        // At the gate the seal is the engine's to move: it flies to the door when the packet arrives.
        if (verifiedOnDoor && !s.seal && s.sealAt === 'packet') s.sealAt = 'door';
      } else if (s.sealAt !== 'packet') {
        // The gate refused: the seal is back beside the packet.
        s.sealAt = 'packet';
        s.seal = p.seal === 'formed';
        s.sealT0 = -9;
        this.flights = this.flights.filter((f) => f.s !== s);
      } else if (p.seal === 'formed' && !s.seal) {
        s.seal = true;
        s.sealT0 = this.T;
      } else if (p.seal !== 'formed') s.seal = false;
    }
    for (const s of [...this.sprites.values()]) {
      if (seen.has(s.id)) continue;
      const e = scene.ended[s.id];
      if (!e) this.drop(s);
      else if (!s.end) {
        s.end = e;
        if (e.digest && e.verified && !s.pat) s.pat = glyph(e.digest);
      }
    }
    if (!this.hasLanding()) this.walletText = scene.wallet.text;
    if (first) {
      this.wpal = [];
      this.walletText = scene.wallet.text;
    }
    if (this.reduced) this.still();
  }

  // ------------------------------------------------------------------ sprites

  private readonly glyphs = new Map<string, number[][]>();

  private glyphOf(hex: string): number[][] {
    let g = this.glyphs.get(hex);
    if (!g) {
      g = glyph(hex);
      this.glyphs.set(hex, g);
    }
    return g;
  }

  private make(p: ScenePacket): Sprite {
    const tag = el(this.root, 'tag');
    tag.hidden = true;
    return {
      id: p.id,
      p,
      n: Math.max(1, p.dots.n),
      part: p.dots.part,
      H: shapeH(Math.max(1, p.dots.n)),
      pal: palette(p.x),
      seed: Number(BigInt(p.id) % 97n),
      mini: !p.current,
      at: 'start',
      mv: null,
      phase: 'rest',
      t0: this.T,
      dur: 0,
      seal: false,
      sealT0: 0,
      sealAt: 'packet',
      pat: p.digest ? glyph(p.digest) : null,
      checked: false,
      beat: false,
      bolted: false,
      red: 0,
      w0: 0,
      cx: 0,
      tag,
    };
  }

  private drop(s: Sprite) {
    s.phase = 'gone';
    s.tag.remove();
    this.sprites.delete(s.id);
    this.flights = this.flights.filter((f) => f.s !== s);
  }

  private wanted(p: ScenePacket): Anchor {
    return p.place === 'queue' ? 'queue' : p.place === 'maverick' ? 'mav' : p.place === 'proof' ? 'prf' : 'gate';
  }

  private cols(s: Sprite) {
    return Math.ceil(s.n / s.H);
  }

  private rows(s: Sprite) {
    return Math.min(s.n, s.H);
  }

  /** The height of a small mark, in dots: it grows a little with the amount. */
  private miniH(s: Sprite) {
    return s.n >= 100 ? 4 : s.n >= 20 ? 3 : s.n >= 4 ? 2 : 1;
  }

  /** Where the front of a packet stands at an anchor. */
  private anchorX(s: Sprite, a: Anchor): number {
    const g = this.g!;
    const m = g.m;
    if (s.mini) {
      const w = this.miniW * m;
      const pitch = w + m;
      switch (a) {
        case 'start':
          return g.XSTART + w;
        case 'queue':
        case 'mav':
        case 'prf':
          return this.queueRight - Math.max(0, this.queueList.indexOf(s)) * pitch;
        case 'gate':
          return g.GX + 2 * g.C - m - Math.max(0, this.heldList.indexOf(s)) * pitch;
        case 'wfront':
          return g.WFRONT;
      }
    }
    const cw = this.cols(s) * m;
    const hc = Math.ceil(this.cols(s) / 2) * m;
    switch (a) {
      case 'start':
      case 'queue':
        return g.XSTART + cw;
      case 'mav':
        return g.MAV + hc;
      case 'prf':
        // With its seal the packet stands as a pair, centred in the bay.
        return s.p.seal === 'none' && !s.seal ? g.PRF + hc : Math.round(g.PRF + (cw - 3 * m - 12 * SP) / 2);
      case 'gate':
        return g.GATEF;
      case 'wfront':
        return g.WFRONT;
    }
  }

  private frontX(s: Sprite): number {
    const m = this.g!.m;
    if (s.mv) {
      const u = ease((this.T - s.mv.t0) / Math.max(0.0001, s.mv.dur));
      return Math.round((s.mv.ax + (this.anchorX(s, s.mv.to) - s.mv.ax) * u) / m) * m;
    }
    return this.anchorX(s, s.at);
  }

  private go(s: Sprite, phase: Phase, dur = 0) {
    s.phase = phase;
    s.t0 = this.T;
    s.dur = dur;
  }

  private ride(s: Sprite, to: Anchor, phase: Phase = 'ride') {
    const ax = this.frontX(s);
    const d = Math.abs(this.anchorX(s, to) - ax);
    s.mv = { ax, to, t0: this.T, dur: 0.36 + d / 520 };
    s.at = to;
    this.go(s, phase, s.mv.dur);
  }

  private dotU(s: Sprite, j: number): number {
    const e = (this.T - s.t0) / Math.max(0.0001, s.dur);
    const st = (0.55 * j) / Math.max(1, s.n);
    return clamp((e - st) / 0.45, 0, 1);
  }

  private hasLanding(): boolean {
    for (const s of this.sprites.values()) if (s.end?.outcome === 'released' && s.end.toWallet) return true;
    return false;
  }

  private step(s: Sprite) {
    const g = this.g!;
    const e = this.T - s.t0;
    const done = e >= s.dur;
    switch (s.phase) {
      case 'leave':
        if (done) this.ride(s, this.wanted(s.p));
        break;
      case 'ride':
        if (!done) break;
        s.mv = null;
        s.phase = 'rest';
        if (s.at === 'gate' && s.seal && s.sealAt === 'packet' && s.pat) {
          // The seal leaves the packet for the door.
          s.seal = false;
          s.sealAt = 'flying';
          this.flights.push({ s, pat: s.pat, x0: this.frontX(s) + 3 * g.m, y0: g.SEALY, p0: SP, x1: g.DOORL, y1: g.DOORT + 4 * g.gm, p1: g.gm, t0: this.T, d: 0.6 });
        }
        break;
      case 'rest': {
        if (s.end) {
          if (s.end.outcome === 'cancelled') {
            this.ride(s, 'start', 'back');
            break;
          }
          if (s.at !== 'gate') {
            this.ride(s, 'gate');
            break;
          }
          if (s.sealAt === 'flying') break;
          // The door shows the check, line by line; then Verified, and a beat before the door moves.
          if (s.end.verified && !s.mini && s.sealAt === 'door' && !s.checked) this.check(s);
          else if (s.end.verified && !s.mini && s.sealAt === 'door' && !s.beat) this.go(s, 'beat', BEAT);
          else this.go(s, 'opening');
          break;
        }
        const want = this.wanted(s.p);
        if (want !== s.at) {
          this.ride(s, want);
          break;
        }
        if (s.p.place === 'held' && !s.bolted) {
          if (s.sealAt === 'flying') break;
          const verified = this.scene?.gate.seal?.id === s.id && this.scene.gate.seal.state === 'verified' && s.sealAt === 'door';
          if (verified && !s.checked) this.check(s);
          else if (verified && !s.beat) this.go(s, 'beat', BEAT);
          else this.go(s, 'bolting', 0.8);
        }
        break;
      }
      case 'check':
        if (!done) break;
        s.checked = true;
        this.go(s, 'beat', BEAT);
        break;
      case 'beat':
        if (!done) break;
        s.beat = true;
        if (s.end) this.go(s, 'opening');
        else this.go(s, 'bolting', 0.8);
        break;
      case 'bolting':
        if (done) {
          s.bolted = true;
          s.phase = 'rest';
          this.onEvent?.('settled', s.id);
        }
        break;
      case 'opening':
        if (this.door.o >= 0.98 && e > 0.15) this.ride(s, 'wfront', 'through');
        break;
      case 'through': {
        if (!done) break;
        s.mv = null;
        const lit = this.scene?.wallet.lit.n ?? 0;
        if (s.end?.toWallet) {
          s.w0 = Math.max(0, lit - s.n);
          for (let j = 0; j < s.n; j++) this.wpal[s.w0 + j] = s.pal;
          if (s.mini) this.finish(s);
          else this.go(s, 'landing', 0.6 + s.n * 0.004);
        } else this.go(s, 'exit', 0.9);
        break;
      }
      case 'landing':
        if (done) this.finish(s);
        break;
      case 'exit':
        if (done) this.settle(s);
        break;
      case 'back':
        if (!done) break;
        s.mv = null;
        if (s.mini) this.settle(s);
        else this.go(s, 'return', 0.5 + s.n * 0.003);
        break;
      case 'return':
        if (done) this.settle(s);
        break;
      case 'gone':
        break;
    }
  }

  /** The money has landed in the wallet. */
  private finish(s: Sprite) {
    this.fresh = { w0: s.w0, n: s.n, t0: this.T, verified: s.end?.verified === true };
    this.walletTint = s.pal[1];
    this.settle(s);
    if (!this.hasLanding() && this.scene) this.walletText = this.scene.wallet.text;
  }

  /** A packet has ended its way: it leaves the canvas, and the page is told. */
  private settle(s: Sprite) {
    this.drop(s);
    this.onEvent?.('settled', s.id);
  }

  /** The gate's check of a verified proof, played on the door. */
  private check(s: Sprite) {
    this.go(s, 'check', CHECK);
    this.onEvent?.('check', s.id);
  }

  private tick(dt: number) {
    const g = this.g;
    const scene = this.scene;
    if (!g || !scene || !scene.ready) return;
    this.T += dt;
    this.slots();
    for (const s of [...this.sprites.values()]) {
      this.step(s);
      const hot = !s.end && s.p.place === 'held' && (s.phase === 'bolting' || s.bolted);
      s.red = approach(s.red, hot ? 1 : 0, dt / (hot ? 0.5 : 0.9));
    }
    for (let i = this.flights.length - 1; i >= 0; i--) {
      const f = this.flights[i];
      if ((this.T - f.t0) / f.d >= 1) {
        f.s.sealAt = 'door';
        this.flights.splice(i, 1);
      }
    }
    let opening = false;
    let bolt = false;
    for (const s of this.sprites.values()) {
      if (s.phase === 'opening' || s.phase === 'through') opening = true;
      if (!s.end && s.p.place === 'held' && (s.phase === 'bolting' || s.bolted)) bolt = true;
    }
    this.door.bolt = approach(this.door.bolt, !opening && bolt ? 1 : 0, dt / 0.35);
    this.door.o = approach(this.door.o, opening ? 1 : 0, dt / 0.6);
    // The seal on the door: while the proof is checked, while a verified withdrawal is held, and while a
    // verified one goes through.
    let pat: number[][] | null = null;
    let ver = false;
    let ok = 0;
    // The check runs down the seal, a third at a time.
    const progress = (s: Sprite) => {
      if (s.phase !== 'check') return 0;
      const e = this.T - s.t0;
      return e >= CHECK_AT[2] ? 3 : e >= CHECK_AT[1] ? 2 : e >= CHECK_AT[0] ? 1 : 0;
    };
    const gs = scene.gate.seal;
    if (gs) {
      const s = this.sprites.get(gs.id);
      if (!s || s.sealAt === 'door') {
        pat = this.glyphOf(gs.digest);
        ver = gs.state === 'verified' && (!s || s.checked);
        ok = s ? progress(s) : 0;
      }
    }
    for (const s of this.sprites.values()) {
      if (s.end?.verified && !s.mini && s.sealAt === 'door' && s.pat) {
        pat = s.pat;
        ver = s.checked;
        ok = progress(s);
      }
    }
    this.door.pat = pat;
    this.door.ver = ver;
    this.door.ok = ok;
  }

  /** Where the small marks stand this frame: the queue before the Maverick stop, the held ones at the door. */
  private slots() {
    const g = this.g!;
    const m = g.m;
    const all = [...this.sprites.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    // The oldest stands nearest to the stop it waits for.
    this.queueList = all.filter((s) => s.mini && !s.end && s.p.place !== 'held');
    this.heldList = all.filter((s) => s.mini && s.p.place === 'held' && s.phase !== 'opening' && s.phase !== 'through' && s.phase !== 'back');
    let right = g.MAV - g.BH1 - m;
    for (const s of this.sprites.values()) {
      if (s.mini || (s.at !== 'mav' && s.mv?.to !== 'mav' && s.phase !== 'leave')) continue;
      const aura = clamp(6 - this.cols(s) * 0.4, 3, 5);
      right = Math.min(right, g.MAV + Math.ceil(this.cols(s) / 2) * m - this.cols(s) * m - (Math.ceil(aura) + 1) * m);
    }
    const left = g.VX + g.VC * m + 5 + 2;
    const room = Math.max(0, right - left);
    this.miniW = this.queueList.length * 3 * m - m <= room ? 2 : 1;
    this.queueRight = right;
  }

  // ------------------------------------------------------------------ drawing

  /** Cells fill a slab of 10 rows column by column, then the slab above: a cell's column and row. */
  private grid(i: number): [number, number] {
    const per = 10 * this.g!.VC;
    const r = i % per;
    return [Math.floor(r / 10), Math.floor(i / per) * 10 + (r % 10)];
  }

  private vcell(i: number): [number, number] {
    const g = this.g!;
    const [col, row] = this.grid(i);
    return [g.VX + (g.VC - 1 - col) * g.m, g.VY + (g.VR - 1 - row) * g.m];
  }

  private wcell(i: number): [number, number] {
    const g = this.g!;
    const [col, row] = this.grid(i);
    return [g.WX + col * g.m, g.WY + (g.VR - 1 - row) * g.m];
  }

  private dot(x: number, y: number, s: number, col: string) {
    const o = (this.g!.m - s) >> 1;
    this.ctx.fillStyle = col;
    this.ctx.fillRect(x + o, y + o, s, s);
  }

  private ring(x: number, y: number, s: number, col: string) {
    const o = (this.g!.m - s) >> 1;
    const c = this.ctx;
    c.fillStyle = col;
    c.fillRect(x + o, y + o, s, 1);
    c.fillRect(x + o, y + o + s - 1, s, 1);
    c.fillRect(x + o, y + o, 1, s);
    c.fillRect(x + o + s - 1, y + o, 1, s);
  }

  private moneyCol(pal: string[], gc: number, gr: number, seed: number): string {
    const v = 0.5 + 0.5 * Math.sin(gc * 0.55 + gr * 0.4 + this.T * 0.9 + seed * 1.7);
    const f = v * 4;
    const lo = Math.floor(f);
    return pal[Math.min(4, lo + (f - lo > BAYER[gr & 3][gc & 3] ? 1 : 0))];
  }

  private corners(x: number, y: number, w: number, h: number, len: number, col: string, t = 1) {
    const c = this.ctx;
    c.fillStyle = col;
    c.fillRect(x, y, len, t);
    c.fillRect(x, y, t, len);
    c.fillRect(x + w - len, y, len, t);
    c.fillRect(x + w - t, y, t, len);
    c.fillRect(x, y + h - t, len, t);
    c.fillRect(x, y + h - len, t, len);
    c.fillRect(x + w - len, y + h - t, len, t);
    c.fillRect(x + w - t, y + h - len, t, len);
  }

  private frameRect(x: number, y: number, w: number, h: number, col: string, dash: boolean) {
    const c = this.ctx;
    c.fillStyle = col;
    if (!dash) {
      c.fillRect(x, y, w, 1);
      c.fillRect(x, y + h - 1, w, 1);
      c.fillRect(x, y, 1, h);
      c.fillRect(x + w - 1, y, 1, h);
      return;
    }
    for (let i = 0; i < w; i += 6) {
      const l = Math.min(3, w - i);
      c.fillRect(x + i, y, l, 1);
      c.fillRect(x + i, y + h - 1, l, 1);
    }
    for (let i = 0; i < h; i += 6) {
      const l = Math.min(3, h - i);
      c.fillRect(x, y + i, 1, l);
      c.fillRect(x + w - 1, y + i, 1, l);
    }
  }

  private drawLane() {
    const g = this.g!;
    const c = this.ctx;
    const m = g.m;
    const y = g.GY + 2;
    const lit = this.door.o > 0.5;
    const pulse = (this.T * 14) % 60;
    const v1 = g.VX + g.VC * m + 5;
    const w0 = g.WX - 6;
    const w1 = g.WX + g.VC * m + 5;
    const post = g.GX + 2 * g.C;
    for (let x = g.VX - Math.ceil(g.VX / m) * m - m, i = -Math.ceil(g.VX / m) - 1; x < g.SW; x += m, i++) {
      const cx = x + m / 2;
      if ((cx > g.VX - 6 && cx < v1) || (cx > w0 && cx < w1)) continue;
      const between = cx > v1 && cx < w0;
      const pd = (((i - pulse) % 60) + 60) % 60;
      const bay = Math.abs(cx - g.MAV) < g.BH1 || Math.abs(cx - g.PRF) < g.BH2;
      c.fillStyle = between && pd < 3 && (cx < post || lit) ? G1 : bay ? G2 : '#41464d';
      c.fillRect(x + ((m - 2) >> 1), y, 2, 2);
    }
    // The two stops on the way to the gate: a pair of brackets on the line, the name under it.
    c.fillStyle = G1;
    for (const [cx, hw] of [[g.MAV, g.BH1], [g.PRF, g.BH2]]) {
      for (const d of [-1, 1]) {
        const x = Math.round(cx + d * hw);
        const sx = d < 0 ? x : x - 4;
        c.fillRect(x, y - 7, 1, 12);
        c.fillRect(sx, y - 7, 5, 1);
        c.fillRect(sx, y + 4, 5, 1);
      }
    }
  }

  /** Give every vault cell its state for this frame: empty, reserved by a withdrawal, chosen in the form, full. */
  private allocate() {
    const scene = this.scene!;
    const v = scene.vault;
    const cells = this.g!.cells;
    this.owners = [];
    let i = Math.min(cells, v.empty);
    this.kind.fill(0, 0, i);
    const reserve = (n: number, pal: string[], seed: number, s?: Sprite) => {
      const start = i;
      const end = Math.min(cells, i + n);
      this.kind.fill(1, i, end);
      this.owner.fill(this.owners.length, i, end);
      this.owners.push({ pal, seed, start, s });
      i = end;
    };
    for (const p of scene.packets) {
      const s = this.sprites.get(p.id);
      reserve(p.dots.n, s?.pal ?? palette(p.x), s?.seed ?? 0, s);
    }
    // A cancelled withdrawal on its way back: its cells stay hollow until the money is home.
    for (const s of this.sprites.values()) if (s.end?.outcome === 'cancelled') reserve(s.n, s.pal, s.seed, s);
    this.chosenStart = i;
    const ch = Math.min(cells - i, v.chosen?.n ?? 0);
    this.kind.fill(2, i, i + ch);
    i += ch;
    this.fullStart = i;
    this.kind.fill(3, i, cells);
  }

  private drawVault() {
    const g = this.g!;
    const scene = this.scene!;
    const m = g.m;
    const T = this.T;
    const ds = m - 2;
    const hs = ds - 2;
    const ch = scene.vault.chosen;
    const cpal = ch ? palette(ch.x) : null;
    const cH = ch ? shapeH(ch.n) : 1;
    let bx0 = 1e9;
    let by0 = 1e9;
    let bx1 = -1e9;
    let by1 = -1e9;
    for (let i = 0; i < g.cells; i++) {
      const [x, y] = this.vcell(i);
      const k = this.kind[i];
      if (k === 0) {
        this.ring(x, y, ds, '#262a30');
      } else if (k === 1) {
        // Reserved: the money is still in the bridge, asked for by a withdrawal. Hollow, in the money's colour.
        const o = this.owners[this.owner[i]];
        const j = i - o.start;
        const s = o.s;
        if (s && s.phase === 'return' && this.dotU(s, j) >= 1) {
          this.dot(x, y, ds, VPAL[2]);
          continue;
        }
        const H = s?.H ?? 8;
        this.ctx.globalAlpha = 0.62;
        this.ring(x, y, ds, this.moneyCol(o.pal, Math.floor(j / H), j % H, o.seed));
        this.ctx.globalAlpha = 1;
      } else if (k === 2 && ch && cpal) {
        const j = i - this.chosenStart;
        const gc = Math.floor(j / cH);
        const gr = j % cH;
        const col = this.moneyCol(cpal, gc, gr, 0);
        const part = ch.part && j === ch.n - 1;
        if (ch.over && (gc + gr) & 1) this.ring(x, y, ds + 1, col);
        else {
          if (part) this.dot(x, y, hs, G25);
          this.dot(x, y, part ? hs : ds + 1, col);
        }
        if (x < bx0) bx0 = x;
        if (y < by0) by0 = y;
        if (x > bx1) bx1 = x;
        if (y > by1) by1 = y;
      } else {
        // Money is coloured, empty is hollow grey.
        const [gc, gr] = this.grid(i);
        const wv = (((T * 7) % 70) - gr - gc * 2 + 280) % 70;
        const f = (0.5 + 0.5 * Math.sin(gc * 0.17 + gr * 0.21 + T * 0.25)) * 4;
        const lo = Math.floor(f);
        const part = scene.vault.part && i === this.fullStart;
        this.dot(x, y, part ? hs : ds, !part && wv < 2 ? VGL : VPAL[Math.min(4, lo + (f - lo > BAYER[gr & 3][gc & 3] ? 1 : 0))]);
      }
    }
    if (ch && ((bx1 - bx0) / m + 1) * ((by1 - by0) / m + 1) <= ch.n * 2.2 + 2) {
      const p = 3;
      const bl = Math.floor(T * 2.5) % 2 === 0;
      this.corners(bx0 - p, by0 - p, bx1 - bx0 + m + 2 * p - 1, by1 - by0 + m + 2 * p - 1, 5, bl ? W : G1);
    }
    this.frameRect(g.VX - 6, g.VY - 6, g.FW, g.FH, G25, false);
  }

  private drawWallet() {
    const g = this.g!;
    const scene = this.scene!;
    const m = g.m;
    const T = this.T;
    const ds = m - 2;
    const hs = ds - 2;
    const on = scene.wallet.connected;
    const wake = on ? (T - this.tConn) / 0.9 : 0;
    const lit = scene.wallet.lit;
    // Money on its way through the gate is not in the wallet's cells yet.
    let hidden = 0;
    const landing: Sprite[] = [];
    for (const s of this.sprites.values()) {
      if (s.end?.outcome !== 'released' || !s.end.toWallet) continue;
      if (s.phase === 'landing') landing.push(s);
      else hidden += s.n;
    }
    const shown = Math.max(0, lit.n - hidden);
    const cool = palette(0.12);
    for (let i = 0; i < g.cells; i++) {
      const [x, y] = this.wcell(i);
      if (i < shown) {
        const l = landing.find((s) => i >= s.w0 && i < s.w0 + s.n);
        if (l && this.dotU(l, i - l.w0) < 1) {
          this.ring(x, y, ds, G3);
          continue;
        }
        const [gc, gr] = this.grid(i);
        const part = lit.part && i === lit.n - 1;
        this.dot(x, y, part ? hs : ds, this.moneyCol(this.wpal[i] ?? cool, gc, gr % 10, 3));
        continue;
      }
      if (!on) {
        this.dot(x, y, 2, G3);
        continue;
      }
      const [col, row] = this.grid(i);
      const d = wake * (g.VC + 14) - col - row * 0.4;
      // Connecting sweeps across the empty cells once.
      if (d < 0) {
        this.dot(x, y, 2, G3);
        continue;
      }
      if (d < 5) {
        this.dot(x, y, ds, d < 2 ? W : G1);
        continue;
      }
      const wv = (((T * 7) % 70) + row - col * 2 + 280) % 70;
      this.ring(x, y, ds, wv < 2 ? G2 : G3);
    }
    this.frameRect(g.WX - 6, g.WY - 6, g.FW, g.FH, on ? (wake < 1.4 ? G1 : G25) : G25, !on);
    const marks: { w0: number; n: number; verified: boolean }[] = landing.map((s) => ({ w0: s.w0, n: s.n, verified: s.end?.verified === true }));
    if (this.fresh && T - this.fresh.t0 < 2.6) marks.push(this.fresh);
    for (const f of marks) {
      let x0 = 1e9;
      let y0 = 1e9;
      let x1 = -1e9;
      let y1 = -1e9;
      for (let j = 0; j < f.n; j++) {
        const [x, y] = this.wcell(f.w0 + j);
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
      // Yellow: the gate let it through on a verdict verified by proof. White: any other release.
      this.corners(x0 - 3, y0 - 3, x1 - x0 + m + 5, y1 - y0 + m + 5, 5, f.verified ? Y : W, f.verified ? 2 : 1);
    }
  }

  private inShape(col: number, row: number, n: number, H: number) {
    return col >= 0 && row >= 0 && row < H && col * H + row < n;
  }

  private distShape(col: number, row: number, n: number, H: number) {
    const fc = Math.floor(n / H);
    const pr = n % H;
    let d = 99;
    if (fc > 0) {
      const ax = col < 0 ? -col : col > fc - 1 ? col - (fc - 1) : 0;
      const ay = row > H - 1 ? row - (H - 1) : 0;
      d = Math.hypot(ax, ay);
    }
    if (pr > 0) {
      const ax = Math.abs(col - fc);
      const ay = row > pr - 1 ? row - (pr - 1) : 0;
      d = Math.min(d, Math.hypot(ax, ay));
    }
    return d;
  }

  /** A withdrawal that is not the visitor's: a small mark on the line. */
  private drawMini(s: Sprite) {
    const g = this.g!;
    const m = g.m;
    const list = s.p.place === 'held' && !s.mv && s.phase === 'rest' ? this.heldList : this.queueList;
    const at = list.indexOf(s);
    const fx = this.frontX(s);
    s.cx = fx - (this.miniW * m) / 2;
    // More marks than the line has room for: the tag gives the count.
    if (s.phase === 'rest' && at >= 0 && fx - this.miniW * m < (s.p.place === 'held' ? g.GATEF + m : g.VX + g.VC * m + 5)) return;
    const h = this.miniH(s);
    const c = this.ctx;
    c.globalAlpha = s.phase === 'exit' ? 1 - clamp((this.T - s.t0) / s.dur, 0, 1) : s.red > 0.5 ? 1 : 0.8;
    for (let q = 0; q < this.miniW; q++) {
      for (let r = 0; r < h; r++) {
        const col = s.red > 0 && s.red >= BAYER[r & 3][q & 3] ? RED : this.moneyCol(s.pal, q, r, s.seed);
        this.dot(fx - (q + 1) * m, g.GY - (r + 1) * m, m - 2, col);
      }
    }
    c.globalAlpha = 1;
  }

  private drawPacket(s: Sprite) {
    const g = this.g!;
    const c = this.ctx;
    const m = g.m;
    const T = this.T;
    const n = s.n;
    const H = s.H;
    const ds = m - 2;
    const hs = ds - 2;
    if (s.phase === 'gone') return;
    if (s.mini) {
      this.drawMini(s);
      return;
    }
    const red = s.red;
    const mc = (gc: number, gr: number) => (red > 0 && red >= BAYER[gr & 3][gc & 3] ? RED : this.moneyCol(s.pal, gc, gr, s.seed));
    const gcr = (j: number) => mc(Math.floor(j / H), j % H);
    const size = (j: number, full: number, half: number) => (s.part && j === n - 1 ? half : full);
    if (s.phase === 'leave' || s.phase === 'landing' || s.phase === 'return') {
      // Every dot flies on its own.
      const fxp = this.frontX(s);
      const o = this.owners.find((x) => x.s === s);
      for (let j = 0; j < n; j++) {
        const col = Math.floor(j / H);
        const row = j % H;
        const fxy: [number, number] = [fxp - (col + 1) * m, g.GY - (row + 1) * m];
        const home = this.vcell(Math.min(g.cells - 1, (o?.start ?? 0) + j));
        let a: [number, number];
        let b: [number, number];
        const u = this.dotU(s, j);
        if (s.phase === 'leave') {
          a = home;
          b = fxy;
        } else if (s.phase === 'return') {
          a = fxy;
          b = home;
          if (u >= 1) continue;
        } else {
          a = fxy;
          b = this.wcell(Math.min(g.cells - 1, s.w0 + j));
          if (u >= 1) continue;
        }
        const e = ease(u);
        const x = Math.round((a[0] + (b[0] - a[0]) * e) / m) * m;
        const y = Math.round((a[1] + (b[1] - a[1]) * e) / m) * m;
        if (u > 0 && u < 1) {
          c.globalAlpha = 0.45;
          this.dot(x - m * (b[0] > a[0] ? 1 : -1), y, 2, gcr(j));
          c.globalAlpha = 1;
        }
        this.dot(x, y, size(j, ds, hs), gcr(j));
      }
      return;
    }
    const fxp = this.frontX(s);
    const cols = this.cols(s);
    const rows = this.rows(s);
    const moving = !!s.mv;
    const speed = s.mv ? (Math.abs(this.anchorX(s, s.mv.to) - s.mv.ax) / Math.max(0.05, s.mv.dur)) * Math.sin(Math.PI * clamp((T - s.mv.t0) / Math.max(0.0001, s.mv.dur), 0, 1)) : 0;
    const dir = s.mv && this.anchorX(s, s.mv.to) < s.mv.ax ? -1 : 1;
    const trail = moving ? Math.min(12, Math.round(speed / 55)) : 0;
    const AURA = clamp(6 - cols * 0.4, 3, 5);
    const Ra = Math.ceil(AURA);
    const c0 = -Ra - (dir < 0 ? trail : 0);
    const c1 = cols - 1 + Ra + (dir > 0 ? trail : 0);
    const fade = s.phase === 'exit' ? 1 - clamp((T - s.t0) / s.dur, 0, 1) : 1;
    for (let col = c0; col <= c1; col++) {
      const x = fxp - (col + 1) * m;
      for (let row = 0; row <= rows - 1 + Ra; row++) {
        if (this.inShape(col, row, n, H)) continue;
        const d = this.distShape(col, row, n, H);
        const b = BAYER[row & 3][col & 3];
        let sz = 0;
        let al = 0;
        if (d <= AURA) {
          const core = AURA * 0.46;
          const den = clamp(1 - (d - core) / (AURA - core + 0.4), 0, 1);
          if (den >= 1 || den * den > b) {
            sz = d <= core + 0.6 ? 3 : 2;
            al = d <= core + 0.6 ? 1 : d < AURA * 0.8 ? 0.9 : 0.7;
          }
        } else if (trail && row < rows) {
          const back = dir > 0 ? col - (cols - 1) : -col;
          if (back > 0 && back <= Ra + trail && (1 - (back - Ra) / (trail + 1)) * 0.55 > b) {
            sz = 2;
            al = 0.5;
          }
        }
        if (!al) continue;
        c.globalAlpha = al * fade;
        this.dot(x, g.GY - (row + 1) * m, sz, mc(col, row));
      }
    }
    c.globalAlpha = fade;
    for (let j = 0; j < n; j++) {
      const col = Math.floor(j / H);
      const row = j % H;
      this.dot(fxp - (col + 1) * m, g.GY - (row + 1) * m, size(j, ds + 1, hs + 1), gcr(j));
    }
    c.globalAlpha = 1;
    const bx = fxp - cols * m;
    const by = g.GY - rows * m;
    s.cx = bx + (cols * m) / 2;
    if (s.seal && s.pat) {
      // The seal forms next to the money, dot by dot.
      const x = fxp + 3 * m;
      const y = g.SEALY;
      const u = clamp((T - s.sealT0) / 0.55, 0, 1);
      c.fillStyle = BG;
      c.fillRect(x - 4, y - 4, 56, 56);
      c.fillStyle = W;
      for (let r = 0; r < 12; r++) for (let q = 0; q < 12; q++) if (s.pat[r][q] && ((r * 7 + q * 13) % 17) / 17 < u) c.fillRect(x + q * SP, y + r * SP, 3, 3);
      this.corners(x - 5, y - 5, 58, 58, 5, u < 1 ? W : G2);
      c.fillStyle = G2;
      for (let xx = fxp + 2; xx < x - 6; xx += 4) c.fillRect(xx, y + 23, 2, 2);
    }
    if (s.end?.verified && s.end.outcome === 'released' && s.checked && (s.phase === 'beat' || s.phase === 'opening' || s.phase === 'through')) {
      const pd = 2 * m;
      this.corners(bx - pd, by - pd, cols * m + 2 * pd, rows * m + pd + 4, m + 3, Y, 2);
    }
  }

  /** One block of the gate's posts and beams. */
  private block(x: number, y: number) {
    const g = this.g!;
    const C = g.C;
    const s = C - Math.max(3, Math.round(C * 0.2));
    const o = (C - s) >> 1;
    this.ctx.fillStyle = g.GS;
    this.ctx.fillRect(x + o, y + o, s, s);
  }

  /**
   * The gate: two posts and two beams in grey. Its door carries the seal while the proof is checked. Money
   * passes between the posts: this draws all but the right post, behind the money (see `drawGateFront`).
   */
  private drawGate() {
    const g = this.g!;
    const C = g.C;
    for (let col = 0; col < 12; col++) this.block(g.GX + col * C, g.GTY);
    for (let col = 1; col <= 10; col++) this.block(g.GX + col * C, g.GTY + 2 * C);
    for (let row = 1; row < 11; row++) this.block(g.GX + 2 * C, g.GTY + row * C);
    this.drawDoor(0, 6);
  }

  /** Columns q0 to q1 - 1 of the door's 12: its left leaf is 0 to 5, its right leaf 6 to 11. */
  private drawDoor(q0: number, q1: number) {
    const g = this.g!;
    const c = this.ctx;
    const gm = g.gm;
    const door = this.door;
    const ss = gm - Math.max(2, Math.round(gm * 0.28));
    const sm = Math.max(2, Math.round(gm * 0.3));
    const s1 = Math.max(1, Math.round(gm / 7));
    const leaf = Math.max(1, Math.round(6 * (1 - door.o)));
    const dot = (x: number, y: number, s: number, col: string) => {
      const o = (gm - s) >> 1;
      c.fillStyle = col;
      c.fillRect(x + o, y + o, s, s);
    };
    for (let r = 0; r < 16; r++) {
      for (let q = q0; q < q1; q++) {
        const vis = q < 6 ? q < leaf : 11 - q < leaf;
        if (!vis) continue;
        const x = g.DOORL + q * gm;
        const y = g.DOORT + r * gm;
        if ((r === 1 || r === 2) && door.bolt > 0 && q < Math.round(12 * door.bolt)) {
          dot(x, y, ss + 1, RED);
          continue;
        }
        const gr = r - 4;
        if (door.pat && gr >= 0) {
          // The seal on the door: grey while the proof is checked, white as each part passes, yellow once verified.
          const passed = gr < door.ok * 4;
          if (door.pat[gr][q]) dot(x, y, door.ver || passed ? ss + 1 : sm + 1, door.ver ? Y : passed ? W : G1);
          else dot(x, y, s1, G3);
          continue;
        }
        const rail = r === 0 || q === 0 || q === 11 || (door.o < 0.2 && (q === 5 || q === 6));
        dot(x, y, rail ? ss : sm, rail ? G25 : G3);
      }
    }
  }

  /**
   * The gate's right post and the right leaf of its door, over the money that passes through: the gate has
   * depth, its left post and left leaf behind.
   */
  private drawGateFront() {
    const g = this.g!;
    const C = g.C;
    const x = g.GX + 9 * C;
    const leaf = Math.max(1, Math.round(6 * (1 - this.door.o)));
    // They hide what passes behind them, gaps between their blocks and dots included: under the lower beam
    // for the post, over the door's height for the leaf as far as it is out.
    this.ctx.fillStyle = BG;
    this.ctx.fillRect(x, g.GTY + 3 * C, C, g.GY - g.GTY - 3 * C);
    this.ctx.fillRect(g.DOORL + (12 - leaf) * g.gm, g.DOORT, leaf * g.gm, 16 * g.gm);
    for (let row = 1; row < 11; row++) this.block(x, g.GTY + row * C);
    this.drawDoor(6, 12);
  }

  private drawFlights() {
    const c = this.ctx;
    for (const f of this.flights) {
      const u = (this.T - f.t0) / f.d;
      if (u >= 1) continue;
      const e = ease(u);
      const p = f.p0 + (f.p1 - f.p0) * e;
      const x = f.x0 + (f.x1 - f.x0) * e;
      const y = f.y0 + (f.y1 - f.y0) * e;
      const s = Math.max(2, Math.round(p * 0.7));
      c.fillStyle = W;
      for (let r = 0; r < 12; r++) for (let q = 0; q < 12; q++) if (f.pat[r][q]) c.fillRect(Math.round(x + q * p + (p - s) / 2), Math.round(y + r * p + (p - s) / 2), s, s);
    }
  }

  private labels() {
    const g = this.g!;
    const scene = this.scene!;
    const unit = esc(scene.symbol);
    html(this.lbl.balV, scene.vault.text ? `<b>${esc(scene.vault.text)}</b> ${unit}` : '');
    const tint = this.fresh && this.T - this.fresh.t0 < 1.2 ? ` style="color:${this.walletTint}"` : '';
    html(this.lbl.balW, !scene.wallet.connected ? 'Not connected' : this.walletText ? `<b${tint}>${esc(this.walletText)}</b> ${unit}` : '');
    const tags: { tg: HTMLElement; x: number }[] = [];
    const top = `${g.GY + 25}px`;
    for (const s of this.sprites.values()) {
      const on = !s.mini && !['leave', 'landing', 'return', 'gone'].includes(s.phase) && !(s.phase === 'through' && s.end?.toWallet);
      if (s.tag.hidden === on) s.tag.hidden = !on;
      if (!on) continue;
      let x = s.cx || this.frontX(s);
      if (s.seal) x += Math.round((3 * g.m + 12 * SP) / 2);
      s.tag.style.top = top;
      tags.push({ tg: s.tag, x });
      const held = !s.end && s.p.place === 'held' && (s.phase === 'bolting' || s.bolted);
      const away = s.end?.outcome === 'released' && !s.end.toWallet && s.end.to ? ` &nbsp;to ${esc(s.end.to)}` : '';
      html(s.tag, `${esc(s.p.no)} &nbsp;<b>${esc(s.p.amount)}</b>${held ? ' &nbsp;<span class="rd">Held</span>' : ''}${away}`);
    }
    const group = (tg: HTMLElement, list: Sprite[], text: string) => {
      const on = list.length > 0;
      if (tg.hidden === on) tg.hidden = !on;
      if (!on) return;
      const xs = list.map((s) => s.cx || this.frontX(s));
      tg.style.top = top;
      tags.push({ tg, x: (Math.min(...xs) + Math.max(...xs)) / 2 });
      html(tg, text);
    };
    group(this.lbl.queue, this.queueList, `${this.queueList.length} waiting`);
    group(this.lbl.held, this.heldList, `<span class="rd">${this.heldList.length} held</span>`);
    if (tags.length > 1) {
      // Two tags close on the line step apart.
      tags.sort((a, b) => a.x - b.x);
      for (let k = 0; k < 2; k++) {
        for (let i = 1; i < tags.length; i++) {
          const a = tags[i - 1];
          const b = tags[i];
          const o = a.x + a.tg.offsetWidth / 2 + 14 - (b.x - b.tg.offsetWidth / 2);
          if (o > 0) {
            a.x -= o / 2;
            b.x += o / 2;
          }
        }
      }
    }
    for (const t of tags) t.tg.style.left = `${Math.round(clamp(t.x, t.tg.offsetWidth / 2 + 4, g.SW - t.tg.offsetWidth / 2 - 4))}px`;
  }

  private frame() {
    const g = this.g;
    const scene = this.scene;
    if (!g || !g.stage) return;
    const c = this.ctx;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.fillStyle = BG;
    c.fillRect(0, 0, g.SW, g.SH);
    this.drawLane();
    if (scene && scene.ready) {
      this.allocate();
      this.drawVault();
      this.drawWallet();
    } else {
      this.frameRect(g.VX - 6, g.VY - 6, g.FW, g.FH, G25, false);
      this.frameRect(g.WX - 6, g.WY - 6, g.FW, g.FH, G25, true);
    }
    this.drawGate();
    if (scene && scene.ready) for (const s of this.sprites.values()) this.drawPacket(s);
    this.drawGateFront();
    if (scene && scene.ready) {
      this.drawFlights();
      this.labels();
    }
  }

  private readonly loop = (now: number) => {
    if (this.raf === -1) return;
    const dt = Math.min(0.1, (now - (this.last || now)) / 1000);
    this.last = now;
    if (this.g?.stage) {
      this.tick(dt);
      this.frame();
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  /** Reduced motion: nothing rides. Every change is drawn once, settled. */
  private still() {
    if (!this.g?.stage) return;
    for (let i = 0; i < 40; i++) this.tick(5);
    this.fresh = null;
    this.frame();
  }

  /** For the checks played in a browser: where each packet stands. */
  debug() {
    return {
      door: { open: this.door.o, bolt: this.door.bolt, seal: this.door.pat !== null, verified: this.door.ver },
      sprites: [...this.sprites.values()].map((s) => ({ id: s.id, phase: s.phase, at: s.at, mini: s.mini, seal: s.seal, sealAt: s.sealAt, red: s.red })),
      walletText: this.walletText,
    };
  }
}
