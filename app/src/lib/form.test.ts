import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import sd1 from '@fixtures/scenarios/sepolia/D1.json';
import sd2 from '@fixtures/scenarios/sepolia/D2.json';
import { capLine, isPreset, parseAmount, predictFeatures, presetFor, sameFeatures } from './form';

const E18 = 10n ** 18n;
const WETH = '0x1caE373541a1C4b99D14E6ecd40D6e400A5b6704' as Address;
const USDC = '0xe53bB7857Ac0EaFbdc009c7fda2Af860E59992C1' as Address;

describe('presetFor', () => {
  it('starts D1 on its recorded withdrawal No. 01 and has nothing after it', () => {
    const p = presetFor(sd1.domain.gate, 1n)!;
    expect([p.id, p.amount, p.recipient]).toEqual([1n, 15n * 10n ** 17n, '0xa11ce00000000000000000000000000000a11ce0']);
    expect(p.l2).toBe(sd1.withdrawals[0].l2_tx_hash);
    expect(presetFor(sd1.domain.gate, 2n)).toBeUndefined();
  });
  it('gives D2 the fifth withdrawal once four are queued', () => {
    const p = presetFor(sd2.domain.gate.toUpperCase().replace('0X', '0x'), 5n)!;
    expect([p.amount, p.recipient, p.features.outflow1hBps, p.features.count1h]).toEqual([150n * E18, '0xbad0000000000000000000000000000000000005', 7500, 5]);
    expect(presetFor(sd2.domain.gate, 6n)).toBeUndefined();
  });
  it('has nothing for a gate without a record', () => {
    expect(presetFor('0x0000000000000000000000000000000000000001', 1n)).toBeUndefined();
  });
  it('is the request only at its exact amount', () => {
    const p = presetFor(sd1.domain.gate, 1n);
    expect(isPreset(p, 15n * 10n ** 17n)).toBe(true);
    expect(isPreset(p, 2n * E18)).toBe(false);
    expect(isPreset(undefined, 2n * E18)).toBe(false);
    expect(isPreset(p, undefined)).toBe(false);
  });
});

describe('parseAmount', () => {
  it('reads decimals and thousands separators', () => {
    expect(parseAmount('1.5', 18)).toBe(15n * 10n ** 17n);
    expect(parseAmount(' 1,000 ', 18)).toBe(1000n * E18);
    expect(parseAmount('.5', 18)).toBe(5n * 10n ** 17n);
  });
  it('refuses what is not a positive number', () => {
    for (const s of ['', '.', '0', '0.0', 'abc', '-1', '1e3', '1.2.3']) expect(parseAmount(s, 18)).toBeUndefined();
  });
});

describe('predictFeatures', () => {
  const T0 = 1_796_133_600n; // the top of a clock hour
  const d2rows = sd2.withdrawals.slice(0, 4).map((w, i) => ({ token: WETH, amount: BigInt(w.amount), recipient: w.recipient as Address, queuedAt: T0 + 192n + BigInt(i) * 12n }));

  it('gives the recorded features for D1 No. 01 on a fresh bridge', () => {
    const p = presetFor(sd1.domain.gate, 1n)!;
    const f = predictFeatures({ rows: [], token: WETH, tokenIndex: 0, amount: p.amount, recipient: p.recipient, balance: 1000n * E18, now: T0 + 500n });
    expect(sameFeatures(f, p.features)).toBe(true);
  });
  it('gives the recorded features for D2 No. 05 while the four before it are in the same clock hour', () => {
    const p = presetFor(sd2.domain.gate, 5n)!;
    const f = predictFeatures({ rows: d2rows, token: WETH, tokenIndex: 0, amount: p.amount, recipient: p.recipient, balance: 1000n * E18, now: T0 + 3_599n });
    expect(f).toEqual(p.features);
  });
  it('no longer matches the record once the clock hour has turned', () => {
    const p = presetFor(sd2.domain.gate, 5n)!;
    const f = predictFeatures({ rows: d2rows, token: WETH, tokenIndex: 0, amount: p.amount, recipient: p.recipient, balance: 1000n * E18, now: T0 + 3_600n });
    expect(f).toEqual({ tokenIndex: 0, amountBps: 1500, outflow1hBps: 1500, outflow24hBps: 7500, count1h: 1, newRecipient: true });
    expect(sameFeatures(f, p.features)).toBe(false);
  });
  it('counts the hour across tokens, outflow by token, and a seen recipient', () => {
    const rows = [
      { token: USDC, amount: 5n, recipient: '0x00000000000000000000000000000000000000aa' as Address, queuedAt: T0 + 10n },
      { token: WETH, amount: 10n * E18, recipient: '0x00000000000000000000000000000000000000AA' as Address, queuedAt: T0 - 3_600n * 23n },
      { token: WETH, amount: 10n * E18, recipient: '0x00000000000000000000000000000000000000bb' as Address, queuedAt: T0 - 3_600n * 24n },
    ];
    const f = predictFeatures({ rows, token: WETH, tokenIndex: 0, amount: 10n * E18, recipient: '0x00000000000000000000000000000000000000aa', balance: 1000n * E18, now: T0 + 20n });
    expect(f).toEqual({ tokenIndex: 0, amountBps: 100, outflow1hBps: 100, outflow24hBps: 200, count1h: 2, newRecipient: false });
  });
  it('clamps at 99,999 and on an empty bridge', () => {
    const base = { rows: [], token: WETH, tokenIndex: 0, recipient: WETH, now: T0 };
    expect(predictFeatures({ ...base, amount: 50n * E18, balance: 1n * E18 }).amountBps).toBe(99_999);
    expect(predictFeatures({ ...base, amount: 1n, balance: 0n }).outflow1hBps).toBe(99_999);
  });
});

describe('capLine', () => {
  it('is under the cap for D1 (1.5 of 50 mWETH)', () => {
    const c = capLine(0n, 15n * 10n ** 17n, 1000n * E18, 500);
    expect([c.used, c.cap, c.over]).toEqual([15n * 10n ** 17n, 50n * E18, false]);
    expect(c.before).toBe(0);
    expect(c.after).toBeCloseTo(0.03, 6);
  });
  it('is over the cap for one D2 withdrawal (150 of 50 mWETH)', () => {
    const c = capLine(0n, 150n * E18, 1000n * E18, 500);
    expect([c.over, c.after]).toEqual([true, 1]);
  });
  it('counts what already left by the fast path, and sits exactly on the cap without being over', () => {
    const on = capLine(30n * E18, 20n * E18, 1000n * E18, 500);
    expect([on.used, on.over, on.before, on.after]).toEqual([50n * E18, false, 0.6, 1]);
    expect(capLine(30n * E18, 20n * E18 + 1n, 1000n * E18, 500).over).toBe(true);
  });
  it('is over on an empty bridge', () => {
    expect(capLine(0n, 1n, 0n, 500).over).toBe(true);
  });
});
