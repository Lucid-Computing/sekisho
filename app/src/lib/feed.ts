// The withdrawal feed, built from the gate's events alone (Queued, Verdict, Locked, Released, Cancelled).
// The reducer is pure so it can be unit-tested; src/state/feed.tsx fetches the logs.
import type { Address, Hex } from 'viem';
import { bytes32ToLabel, Status } from './format';

export interface Features {
  tokenIndex: number;
  amountBps: number;
  outflow1hBps: number;
  outflow24hBps: number;
  count1h: number;
  newRecipient: boolean;
}

export interface TxRef {
  hash: Hex;
  blockNumber: bigint;
}

export interface WithdrawalRow {
  id: bigint;
  token: Address;
  amount: bigint;
  recipient: Address;
  configEpoch: bigint;
  features: Features;
  queued: TxRef;
  /** Block timestamp of the Queued event: the gate's queuedAt. */
  queuedAt?: bigint;
  status: number;
  verdict?: { v: number; route: string; digest: Hex; tx: TxRef };
  lock?: { unlockAt: bigint; reason: string; tx: TxRef };
  release?: { path: string; tx: TxRef };
  cancel?: { tx: TxRef };
}

/** A decoded gate log, in the shape viem's getContractEvents returns. */
export interface GateLog {
  eventName: string;
  args: Record<string, unknown>;
  transactionHash: Hex | null;
  blockNumber: bigint | null;
  logIndex: number | null;
}

function txOf(log: GateLog): TxRef {
  return { hash: log.transactionHash ?? '0x', blockNumber: log.blockNumber ?? 0n };
}

function order(a: GateLog, b: GateLog): number {
  const ba = a.blockNumber ?? 0n;
  const bb = b.blockNumber ?? 0n;
  if (ba !== bb) return ba < bb ? -1 : 1;
  return (a.logIndex ?? 0) - (b.logIndex ?? 0);
}

/**
 * Apply gate logs to the rows, in chain order. Returns a new map; the input is not changed.
 * Status follows the events: Queued -> Pending, Locked -> Locked, Released -> Released, Cancelled -> Cancelled.
 */
export function applyGateLogs(rows: ReadonlyMap<bigint, WithdrawalRow>, logs: readonly GateLog[]): Map<bigint, WithdrawalRow> {
  const next = new Map(rows);
  for (const log of [...logs].sort(order)) {
    const a = log.args;
    const id = a.id as bigint | undefined;
    if (id === undefined) continue;
    if (log.eventName === 'Queued') {
      const f = a.features as Features;
      next.set(id, {
        id,
        token: a.token as Address,
        amount: a.amount as bigint,
        recipient: a.recipient as Address,
        configEpoch: BigInt(a.configEpoch as bigint | number),
        features: {
          tokenIndex: Number(f.tokenIndex),
          amountBps: Number(f.amountBps),
          outflow1hBps: Number(f.outflow1hBps),
          outflow24hBps: Number(f.outflow24hBps),
          count1h: Number(f.count1h),
          newRecipient: Boolean(f.newRecipient),
        },
        queued: txOf(log),
        status: Status.Pending,
      });
      continue;
    }
    const row = next.get(id);
    if (!row) continue; // an event for a withdrawal queued before the scan started
    const updated: WithdrawalRow = { ...row };
    switch (log.eventName) {
      case 'Verdict':
        updated.verdict = {
          v: Number(a.v),
          route: bytes32ToLabel(a.route as Hex),
          digest: a.digest as Hex,
          tx: txOf(log),
        };
        break;
      case 'Locked':
        updated.status = Status.Locked;
        updated.lock = { unlockAt: BigInt(a.unlockAt as bigint), reason: bytes32ToLabel(a.reason as Hex), tx: txOf(log) };
        break;
      case 'Released':
        updated.status = Status.Released;
        updated.release = { path: bytes32ToLabel(a.path as Hex), tx: txOf(log) };
        break;
      case 'Cancelled':
        updated.status = Status.Cancelled;
        updated.cancel = { tx: txOf(log) };
        break;
      default:
        continue;
    }
    next.set(id, updated);
  }
  return next;
}

/** Transaction hashes a row refers to (for gas lookups). */
export function txHashesOf(row: WithdrawalRow): Hex[] {
  const out = [row.queued.hash, row.verdict?.tx.hash, row.lock?.tx.hash, row.release?.tx.hash, row.cancel?.tx.hash];
  return [...new Set(out.filter((h): h is Hex => !!h && h !== '0x'))];
}
