import { describe, expect, it } from 'vitest';
import { stringToHex, type Hex } from 'viem';
import { applyGateLogs, txHashesOf, type GateLog, type WithdrawalRow } from './feed';
import { Status } from './format';

const label = (s: string) => stringToHex(s, { size: 32 });
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

function log(eventName: string, args: Record<string, unknown>, block: number, index = 0): GateLog {
  return { eventName, args, transactionHash: tx(block), blockNumber: BigInt(block), logIndex: index };
}

const features = { tokenIndex: 0, amountBps: 15, outflow1hBps: 15, outflow24hBps: 15, count1h: 1, newRecipient: true };
const queued = (id: bigint, block: number) =>
  log('Queued', { id, token: '0x5FbDB2315678afecb367f032d93F642f64180aa3', amount: 10n, recipient: '0xa11ce00000000000000000000000000000a11ce0', configEpoch: 0n, features }, block);

describe('applyGateLogs', () => {
  it('builds rows from Queued, then follows Verdict, Locked, Released, Cancelled', () => {
    let rows: Map<bigint, WithdrawalRow> = new Map();
    rows = applyGateLogs(rows, [queued(1n, 10), queued(2n, 11), queued(3n, 12)]);
    expect([...rows.values()].map((r) => r.status)).toEqual([Status.Pending, Status.Pending, Status.Pending]);

    rows = applyGateLogs(rows, [
      // Out of order on purpose: the reducer sorts by block and log index.
      log('Released', { id: 1n, path: label('fast') }, 13, 1),
      log('Verdict', { id: 1n, v: 1, route: label('mock'), digest: tx(99) }, 13, 0),
      log('Verdict', { id: 2n, v: 2, route: label('mock'), digest: tx(98) }, 14, 0),
      log('Locked', { id: 2n, unlockAt: 999n, reason: label('suspicious') }, 14, 1),
      log('Cancelled', { id: 2n }, 15),
      log('Locked', { id: 3n, unlockAt: 555n, reason: label('timeout') }, 16),
    ]);
    const [r1, r2, r3] = [rows.get(1n)!, rows.get(2n)!, rows.get(3n)!];
    expect(r1.status).toBe(Status.Released);
    expect(r1.verdict).toMatchObject({ v: 1, route: 'mock' });
    expect(r1.release?.path).toBe('fast');
    expect(r2.status).toBe(Status.Cancelled);
    expect(r2.lock).toMatchObject({ reason: 'suspicious', unlockAt: 999n });
    expect(r3).toMatchObject({ status: Status.Locked, lock: { reason: 'timeout' } });
    expect(r3.verdict).toBeUndefined();
    expect(txHashesOf(r1)).toEqual([tx(10), tx(13)]);
  });

  it('does not change its input and ignores events for unknown withdrawals', () => {
    const before = applyGateLogs(new Map(), [queued(1n, 10)]);
    const after = applyGateLogs(before, [log('Cancelled', { id: 1n }, 11), log('Cancelled', { id: 7n }, 11, 1)]);
    expect(before.get(1n)!.status).toBe(Status.Pending);
    expect(after.get(1n)!.status).toBe(Status.Cancelled);
    expect(after.has(7n)).toBe(false);
  });
});
