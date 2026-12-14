// The request form's logic: the withdrawal on record it starts on, what the gate would write for a request
// made now, and the fast path's cap line. Pure functions, unit-tested.
import { parseUnits, type Address, type Hex } from 'viem';
import sd1 from '@fixtures/scenarios/sepolia/D1.json';
import sd2 from '@fixtures/scenarios/sepolia/D2.json';
import type { Features, WithdrawalRow } from './feed';

/** A withdrawal of a recorded run: asked again with these inputs, the gate builds the request on record. */
export interface Preset {
  id: bigint;
  tokenIndex: number;
  amount: bigint;
  recipient: Address;
  /** The rollup transaction hash the record posted it with. */
  l2: Hex;
  /** The features the gate computed for it on the public chain. */
  features: Features;
}

const FIXTURES = [sd1, sd2];

/**
 * The next withdrawal on record for this gate: the fixture withdrawal whose number is the next the gate
 * will give. Undefined when the record has none for that number (or for this gate, as on Anvil).
 */
export function presetFor(gate: string, nextId: bigint): Preset | undefined {
  const fixture = FIXTURES.find((f) => f.domain.gate.toLowerCase() === gate.toLowerCase());
  const w = fixture?.withdrawals.find((x) => BigInt(x.id) === nextId);
  if (!w) return undefined;
  return { id: BigInt(w.id), tokenIndex: w.token_index, amount: BigInt(w.amount), recipient: w.recipient as Address, l2: w.l2_tx_hash as Hex, features: w.expected_features };
}

/** A typed amount in base units; undefined when it is not a positive number. */
export function parseAmount(text: string, decimals: number): bigint | undefined {
  const clean = text.trim().replace(/,/g, '');
  if (!/^\d*\.?\d*$/.test(clean) || clean === '' || clean === '.') return undefined;
  try {
    const v = parseUnits(clean as `${number}`, decimals);
    return v > 0n ? v : undefined;
  } catch {
    return undefined;
  }
}

const HOUR = 3600n;
const bps = (value: bigint, balance: bigint): number => (balance === 0n ? 99_999 : Number((value * 10_000n) / balance > 99_999n ? 99_999n : (value * 10_000n) / balance));

export interface FeatureInput {
  /** Every withdrawal the gate has queued (the feed's rows), any order. */
  rows: readonly Pick<WithdrawalRow, 'token' | 'amount' | 'recipient' | 'queuedAt'>[];
  token: Address;
  tokenIndex: number;
  amount: bigint;
  recipient: Address;
  /** The bridge's balance of the token now. */
  balance: bigint;
  /** The chain's clock now, in seconds. */
  now: bigint;
}

/**
 * What the gate would write for a withdrawal queued now (SPEC § 2.2): shares of the bridge's balance, and
 * outflow counted by clock hour. Used before a request, to say whether it would still match the record.
 */
export function predictFeatures(i: FeatureInput): Features {
  const hour = i.now / HOUR;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  let out1 = i.amount;
  let out24 = i.amount;
  let count = 1;
  for (const r of i.rows) {
    if (r.queuedAt === undefined) continue;
    const h = r.queuedAt / HOUR;
    if (h === hour) count++;
    if (!same(r.token, i.token)) continue;
    if (h === hour) out1 += r.amount;
    if (h + 24n > hour && h <= hour) out24 += r.amount;
  }
  return {
    tokenIndex: i.tokenIndex,
    amountBps: bps(i.amount, i.balance),
    outflow1hBps: bps(out1, i.balance),
    outflow24hBps: bps(out24, i.balance),
    count1h: Math.min(count, 9_999),
    newRecipient: !i.rows.some((r) => same(r.recipient, i.recipient)),
  };
}

export function sameFeatures(a: Features, b: Features): boolean {
  return a.tokenIndex === b.tokenIndex && a.amountBps === b.amountBps && a.outflow1hBps === b.outflow1hBps && a.outflow24hBps === b.outflow24hBps && a.count1h === b.count1h && a.newRecipient === b.newRecipient;
}

/** Whether a typed request is the preset: same amount, and so sent with the record's recipient and hash. */
export function isPreset(p: Preset | undefined, amount: bigint | undefined): p is Preset {
  return p !== undefined && amount !== undefined && p.amount === amount;
}

export interface CapLine {
  /** Fast-path outflow of the last 24 clock hours, this amount included. */
  used: bigint;
  /** FAST_CAP_BPS of the bridge's balance now. */
  cap: bigint;
  /** The gate's own test: used * 10,000 > balance * FAST_CAP_BPS. A CLEAN verdict would then lock with reason cap. */
  over: boolean;
  /** Shares of the cap, 0 to 1, for the bar: what was used before, and with this amount. */
  before: number;
  after: number;
}

/** The line `Fast path, 24 h`: what a CLEAN verdict would have to fit under (SPEC § 2.2, fast-path cap). */
export function capLine(fastOutflow24h: bigint, amount: bigint, balance: bigint, capBps: number): CapLine {
  const used = fastOutflow24h + amount;
  const cap = (balance * BigInt(capBps)) / 10_000n;
  const over = used * 10_000n > balance * BigInt(capBps);
  const share = (x: bigint) => (cap === 0n ? (x > 0n ? 1 : 0) : Math.min(1, Number((x * 10_000n) / cap) / 10_000));
  return { used, cap, over, before: share(fastOutflow24h), after: share(used) };
}
