import { describe, expect, it } from 'vitest';
import { parseDeployment, parseRecords } from '../config';
import d1 from '../../../deployments/sepolia-D1.json';
import d2 from '../../../deployments/sepolia-D2.json';
import txs1 from '../../../deployments/sepolia-D1.txs.json';
import txs2 from '../../../deployments/sepolia-D2.txs.json';
import { storyOf } from './story';

const records = parseRecords([
  { name: 'sepolia-D1', entries: txs1 },
  { name: 'sepolia-D2', entries: txs2 },
]);
const E18 = 10n ** 18n;

describe('storyOf', () => {
  it('reads each Sepolia stack as the story of its run on record', () => {
    expect(storyOf({ stack: 'sepolia-D1', records, deployment: parseDeployment(d1) })).toEqual({ stack: 'sepolia-D1', id: 1n, amount: 15n * 10n ** 17n, word: 'CLEAN', title: 'Normal withdrawal' });
    expect(storyOf({ stack: 'sepolia-D2', records, deployment: parseDeployment(d2) })).toEqual({ stack: 'sepolia-D2', id: 5n, amount: 150n * E18, word: 'FLAG', title: 'Drain attack' });
  });
  it('has none for a stack without a run on record', () => {
    expect(storyOf({ stack: 'anvil', records, deployment: parseDeployment(d1) })).toBeNull();
  });
});
