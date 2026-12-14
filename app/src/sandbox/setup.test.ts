import { describe, expect, it } from 'vitest';
import { parseRecords } from '../config';
import txs1 from '../../../deployments/sepolia-D1.txs.json';
import txs2 from '../../../deployments/sepolia-D2.txs.json';
import { queuedBeforeRun, setupOf } from './setup';

const records = parseRecords([
  { name: 'sepolia-D1', entries: txs1 },
  { name: 'sepolia-D2', entries: txs2 },
  // A record of refusals and an escalation only, as D3 and D4 left on Sepolia: no verdict was accepted.
  {
    name: 'sepolia-D3D4',
    entries: [
      { step: 'queue 2', tx: `0x${'1'.repeat(64)}`, block: 1, gasUsed: 1, status: 'ok' },
      { step: "D3 D1's proof as CLEAN", tx: `0x${'2'.repeat(64)}`, block: 2, gasUsed: 1, status: 'reverted' },
      { step: 'D4 escalate 2', tx: `0x${'3'.repeat(64)}`, block: 3, gasUsed: 1, status: 'ok' },
    ],
  },
]);

describe('setupOf', () => {
  it('takes a stack from its first transaction up to its first withdrawal', () => {
    const steps = setupOf({ stack: 'sepolia-D1', records })!.map((e) => e.step);
    expect(steps[0]).toBe('deploy create3-factory');
    expect(steps.at(-1)).toBe('deposit USDC');
    expect(steps).toHaveLength(15);
    expect(steps.some((s) => s.startsWith('queue') || s.startsWith('verdict'))).toBe(false);
  });
  it('puts the shared CREATE3 factory first for a stack that did not deploy it', () => {
    const steps = setupOf({ stack: 'sepolia-D2', records })!.map((e) => e.step);
    expect(steps.slice(0, 2)).toEqual(['deploy create3-factory', 'deploy weth']);
    expect(steps.slice(0, 15).at(-1)).toBe('deposit USDC');
  });
  it('adds the withdrawals queued before the run on record, so the next request is the recorded one', () => {
    const steps = setupOf({ stack: 'sepolia-D2', records })!.map((e) => e.step);
    expect(steps.slice(15)).toEqual(['queue 1', 'queue 2', 'queue 3', 'queue 4']);
    expect(steps.some((s) => s === 'queue 5' || s.startsWith('verdict') || s.startsWith('council'))).toBe(false);
    // D1's run on record is for No. 01: nothing is queued before it.
    expect(queuedBeforeRun(records[0].entries)).toEqual([]);
    expect(queuedBeforeRun(records[1].entries).map((e) => e.step)).toEqual(['queue 1', 'queue 2', 'queue 3', 'queue 4']);
    // A record without an accepted verdict (D3 and D4 only refuse and escalate) replays no withdrawal.
    expect(queuedBeforeRun(records[2].entries)).toEqual([]);
  });
  it('refuses a stack with no recorded deployment', () => {
    expect(setupOf({ stack: 'sepolia-D3D4', records })).toBeNull();
    expect(setupOf({ stack: 'anvil', records: [] })).toBeNull();
    expect(setupOf({ stack: 'sepolia-D2', records: records.filter((r) => r.name === 'sepolia-D2') })).toBeNull();
  });
});
