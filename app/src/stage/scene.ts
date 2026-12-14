// The scene: what the stage must show, as a pure function of what the chain and the replay say. The canvas
// (engine.ts) draws a scene and animates from one scene to the next; it never decides where money is.
//
// The vault is the bridge's real balance of the token, spread over 1,000 cells, or fewer on a smaller window
// (the box sizes of layout.ts). A withdrawal that has not ended keeps its amount in the bridge: those cells
// are reserved (drawn hollow) and the amount stands on the line as a packet. The wallet is the connected
// wallet's real balance.
import { getAddress, type Address, type Hex } from 'viem';
import type { WithdrawalRow } from '../lib/feed';
import { capLine } from '../lib/form';
import { stepOf, verifiedByProof, type FlowIn } from '../lib/flow';
import { formatAmount, Status } from '../lib/format';

/** The most cells a box holds: the large size's. */
export const CELLS = 1000;

/** A count of cells; `part` when the last one is only partly filled (drawn as a smaller dot). */
export interface Cells {
  n: number;
  part: boolean;
}

/** An amount as cells of `cell` base units each, in a box of `cells`. Any positive amount lights at least one cell. */
export function cellsOf(amount: bigint, cell: bigint, cells = CELLS): Cells {
  if (amount <= 0n || cell <= 0n) return { n: 0, part: false };
  const whole = amount / cell;
  const part = amount % cell > 0n;
  const n = Number(whole > BigInt(cells) ? BigInt(cells) : whole) + (part ? 1 : 0);
  return { n: Math.min(n, cells), part: part && n <= cells };
}

/**
 * One cell's worth: the bridge's deposits over the box's cells. For the 1,000 mWETH stacks: 1 mWETH a cell in
 * the large box (1,000 cells), 2 in the medium one (500), 10 in the small one (100).
 */
export function cellValue(totalDeposited: bigint | undefined, balance: bigint | undefined, cells = CELLS): bigint {
  const most = [totalDeposited ?? 0n, balance ?? 0n].reduce((a, b) => (a > b ? a : b), 0n);
  const v = (most + BigInt(cells) - 1n) / BigInt(cells);
  return v > 0n ? v : 1n;
}

/** Where a packet stands on the line. */
export type Place = 'queue' | 'maverick' | 'proof' | 'gate' | 'held';

export interface ScenePacket {
  id: string;
  /** "No. 05" */
  no: string;
  /** "150 mWETH" */
  amount: string;
  dots: Cells;
  /** Its share of the fast path's cap as things stand, the fast-path outflow of the last 24 h included. Above 1: over the cap. */
  x: number;
  place: Place;
  /** The visitor's own withdrawal in the widget: drawn at full size. Any other is a small mark. */
  current: boolean;
  /** The proof's seal beside the packet: being made, or made. Never on the mock route. */
  seal: 'none' | 'forming' | 'formed';
  /** The claim digest the seal is drawn from. */
  digest?: Hex;
}

export interface SceneEnd {
  outcome: 'released' | 'cancelled';
  /** The money went to the connected wallet (it lands there on the stage). */
  toWallet: boolean;
  /** The recipient, shortened, when it is not the connected wallet. */
  to?: string;
  /** Released by the fast path on a verdict accepted with a proof. */
  verified: boolean;
  digest?: Hex;
  dots: Cells;
  x: number;
}

export interface Scene {
  /** False until the bridge's balance has been read. */
  ready: boolean;
  symbol: string;
  vault: {
    /** Cells that hold money nobody has asked for. */
    full: number;
    /** The first full cell is only partly filled. */
    part: boolean;
    /** Cells whose money a withdrawal that has not ended has asked for. */
    reserved: number;
    /** Cells the amount typed in the form would take. */
    chosen: (Cells & { x: number; over: boolean }) | null;
    /** Cells whose money has left the bridge. */
    empty: number;
    text: string;
  };
  wallet: { connected: boolean; lit: Cells; text: string };
  /** Withdrawals of the token that have not ended, oldest first. */
  packets: ScenePacket[];
  /** How each ended withdrawal ended, by id: the canvas plays it for a packet it was showing. */
  ended: Record<string, SceneEnd>;
  /** The names of the two stops on the line. On the mock route no model runs and no proof exists, and they say so. */
  stops: { model: [string, string]; proof: [string, string] };
  gate: {
    /** A withdrawal is held: the door is bolted. */
    bolt: boolean;
    /** The seal on the door: while the visitor's proof is checked, and while their verified withdrawal is held. */
    seal: { id: string; digest: Hex; state: 'checking' | 'verified' } | null;
  };
}

export interface SceneIn {
  token: Address;
  symbol: string;
  decimals: number;
  /** The bridge's balance of the token, its deposits so far, and what left by the fast path in 24 h. */
  vaultBalance?: bigint;
  totalDeposited?: bigint;
  fastOutflow24h?: bigint;
  capBps?: number;
  wallet?: Address;
  walletBalance?: bigint;
  rows: readonly WithdrawalRow[];
  /** The widget's withdrawal and where its flow stands. */
  current: bigint | null;
  flow: FlowIn;
  /** The claim digest of the run on record for the widget's withdrawal. */
  digest?: Hex;
  /** The amount typed in the form of a new withdrawal, when a wallet is connected. */
  draft?: bigint;
  /** The verifier's route is the mock: no model, no proof. */
  mock?: boolean;
  /** The cells of the box the stage draws (layout.ts). */
  cells?: number;
}

const no = (id: bigint) => `No. ${id.toString().padStart(2, '0')}`;

export function sceneOf(i: SceneIn): Scene {
  const cells = i.cells ?? CELLS;
  const cell = cellValue(i.totalDeposited, i.vaultBalance, cells);
  const cellsOfAmount = (amount: bigint) => cellsOf(amount, cell, cells);
  const balance = i.vaultBalance ?? 0n;
  const fast = i.fastOutflow24h ?? 0n;
  const share = (amount: bigint): number => {
    const c = capLine(fast, amount, balance, i.capBps ?? 0);
    if (c.cap === 0n) return 3;
    return Math.min(3, Number((c.used * 1000n) / c.cap) / 1000);
  };
  const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
  const rows = i.rows.filter((r) => same(r.token, i.token)).sort((a, b) => (a.id < b.id ? -1 : 1));

  const packets: ScenePacket[] = [];
  const ended: Record<string, SceneEnd> = {};
  let seal: Scene['gate']['seal'] = null;
  for (const r of rows) {
    const id = r.id.toString();
    const dots = cellsOfAmount(r.amount);
    if (r.status === Status.Released || r.status === Status.Cancelled) {
      const toWallet = same(r.recipient, i.wallet);
      ended[id] = {
        outcome: r.status === Status.Released ? 'released' : 'cancelled',
        toWallet,
        to: toWallet ? undefined : `${getAddress(r.recipient).slice(0, 6)}…${getAddress(r.recipient).slice(-4)}`,
        verified: r.status === Status.Released && r.release?.path === 'fast' && verifiedByProof(r),
        digest: r.verdict?.digest,
        dots,
        x: share(r.amount),
      };
      continue;
    }
    if (r.status !== Status.Pending && r.status !== Status.Locked) continue;
    const current = i.current !== null && r.id === i.current;
    // Only the active withdrawal rides the stage; background queued rows stay in Activity.
    if (!current) continue;
    let place: Place = r.status === Status.Locked ? 'held' : 'queue';
    let packetSeal: ScenePacket['seal'] = 'none';
    let digest: Hex | undefined;
    if (current && r.status === Status.Pending) {
      const step = stepOf(i.flow);
      const record = i.flow.mode === 'record';
      place = step === 4 && i.flow.gate === 'sending' ? 'gate' : step >= 3 ? 'proof' : 'maverick';
      if (record && step >= 3) {
        packetSeal = i.flow.replay.proved ? 'formed' : 'forming';
        digest = i.digest;
      }
      if (record && place === 'gate' && i.digest) seal = { id, digest: i.digest, state: 'checking' };
    }
    if (current && r.status === Status.Locked && verifiedByProof(r)) seal = { id, digest: r.verdict!.digest, state: 'verified' };
    packets.push({ id, no: no(r.id), amount: `${formatAmount(r.amount, i.decimals)} ${i.symbol}`, dots, x: share(r.amount), place, current, seal: packetSeal, digest });
  }

  const held = cellsOfAmount(balance);
  const reserved = Math.min(held.n, packets.reduce((s, p) => s + p.dots.n, 0));
  const free = held.n - reserved;
  let chosen: Scene['vault']['chosen'] = null;
  if (i.draft !== undefined && i.draft > 0n && i.current === null && i.wallet !== undefined) {
    const c = cellsOfAmount(i.draft);
    const n = Math.min(c.n, free);
    if (n > 0) chosen = { n, part: c.part && n === c.n, x: share(i.draft), over: capLine(fast, i.draft, balance, i.capBps ?? 0).over };
  }
  const lit = i.wallet !== undefined && i.walletBalance !== undefined ? cellsOfAmount(i.walletBalance) : { n: 0, part: false };
  return {
    ready: i.vaultBalance !== undefined,
    symbol: i.symbol,
    vault: {
      full: free - (chosen?.n ?? 0),
      part: held.part,
      reserved,
      chosen,
      empty: cells - held.n,
      text: i.vaultBalance === undefined ? '' : formatAmount(balance, i.decimals),
    },
    wallet: {
      connected: i.wallet !== undefined,
      lit,
      text: i.wallet === undefined ? 'Not connected' : i.walletBalance === undefined ? '' : formatAmount(i.walletBalance, i.decimals),
    },
    packets,
    ended,
    stops: i.mock ? { model: ['Mock', 'no model'], proof: ['Proof', 'none'] } : { model: ['Maverick', ''], proof: ['Proof', ''] },
    gate: { bolt: packets.some((p) => p.place === 'held'), seal },
  };
}
